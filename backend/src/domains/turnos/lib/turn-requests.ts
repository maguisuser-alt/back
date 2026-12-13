/**
 * Solicitud de turno con respuesta (ADR 0005, plan 2026-12-12 §3-§6).
 *
 * ÚNICO punto que modifica `Turn.request` (y, de paso, `estado`, `rejectionReason`
 * y `novedades` cuando la solicitud se acepta o rechaza). Lo usan las cuatro
 * vías de respuesta (enlace, WhatsApp, app y supervisor), el job y las rutas.
 *
 * La lógica es pura salvo el almacén inyectable (`TurnRequestRepo`), así se
 * prueba sin Mongo. Toda escritura es una actualización condicional.
 */
import type { Turn, TurnNovedad, TurnRequest, TurnRequestChannelState, TurnRequestEvent, TurnRequestStatus, TurnRequestVia, TurnStatus } from '../types.js'
import { isValidEmail } from '../../../core/email/address.js'
import { zonedTimeToMs } from './geo.js'
import { deriveRequestToken, generateRequestId, hashRequestToken } from './turn-request-token.js'
import type { CasFilter, RequestPatch, TurnRequestRepo } from './turn-requests-repo.js'

export const MIN_LEAD_MS = 15 * 60_000          // el turno debe empezar en más de 15 min
export const MIN_EXPIRY_LEAD_MS = 30 * 60_000   // expiresAt por defecto: al menos now + 30 min
export const MIN_CUSTOM_EXPIRY_MS = 15 * 60_000 // expiresAt pedido: > now + 15 min
export const REMINDER_MIN_WINDOW_MS = 2 * 3_600_000
export const DEFAULT_CONFIRM_HOURS = 4
export const MAX_TURNS_PER_REQUEST = 50
export const TOKEN_TTL_AFTER_EXPIRY_MS = 7 * 86_400_000

// ── Errores por turno (mensajes de §5.1) ─────────────────────────────────────

export type TurnRequestErrorCode =
  | 'TURN_NOT_FOUND' | 'NO_ASSIGNEE' | 'TURN_STARTED' | 'TURN_TOO_SOON'
  | 'ALREADY_RESPONDED' | 'ALREADY_CONFIRMED' | 'INVALID_STATE' | 'NO_CHANNEL'

export const TURN_REQUEST_ERROR_MESSAGES: Record<TurnRequestErrorCode, string> = {
  TURN_NOT_FOUND: 'El turno no existe o no es de tu empresa.',
  NO_ASSIGNEE: 'El turno no tiene trabajador asignado.',
  TURN_STARTED: 'El trabajador ya marcó entrada en este turno.',
  TURN_TOO_SOON: 'El turno empieza en menos de 15 minutos; avisa por teléfono.',
  ALREADY_CONFIRMED: 'El trabajador ya confirmó este turno.',
  ALREADY_RESPONDED: 'La solicitud ya tiene respuesta. Usa Reenviar si quieres pedirla de nuevo.',
  INVALID_STATE: 'El turno ya no admite una solicitud en su estado actual.',
  NO_CHANNEL: 'El trabajador no tiene teléfono ni correo válidos. Pide el enlace para compartirlo.',
}

// ── Vista pública (lo que ve la UI) ──────────────────────────────────────────

export type TurnRequestPublicView = Pick<TurnRequest,
  'id' | 'status' | 'attempt' | 'sentAt' | 'sentByUserName' | 'expiresAt' | 'reminderAt'
  | 'respondedAt' | 'respondedVia' | 'onBehalf' | 'late' | 'reason' | 'cancelReason'> & {
  channels: { whatsapp?: TurnRequestChannelState['status']; correo?: TurnRequestChannelState['status']; enlace?: boolean }
}

/** Estado efectivo: una 'enviada' ya vencida cuenta como 'vencida' aunque el job no haya pasado. */
export function effectiveStatus(request: Pick<TurnRequest, 'status' | 'expiresAt'>, nowMs: number): TurnRequestStatus {
  if (request.status === 'enviada' && Date.parse(request.expiresAt) <= nowMs) return 'vencida'
  return request.status
}

export function toPublicView(request: TurnRequest, nowMs: number = Date.now()): TurnRequestPublicView {
  const view: TurnRequestPublicView = {
    id: request.id,
    status: effectiveStatus(request, nowMs),
    attempt: request.attempt,
    sentAt: request.sentAt,
    expiresAt: request.expiresAt,
    channels: {},
  }
  if (request.sentByUserName) view.sentByUserName = request.sentByUserName
  if (request.reminderAt) view.reminderAt = request.reminderAt
  if (request.respondedAt) view.respondedAt = request.respondedAt
  if (request.respondedVia) view.respondedVia = request.respondedVia
  if (request.onBehalf) view.onBehalf = true
  if (request.late) view.late = true
  if (request.reason) view.reason = request.reason
  if (request.cancelReason) view.cancelReason = request.cancelReason
  if (request.channels?.whatsapp) view.channels.whatsapp = request.channels.whatsapp.status
  if (request.channels?.correo) view.channels.correo = request.channels.correo.status
  if (request.channels?.enlace) view.channels.enlace = true
  return view
}

// ── Permisos ─────────────────────────────────────────────────────────────────

const isSupervisorCargo = (cargo?: string) => Boolean(cargo?.toLowerCase().includes('supervisor'))

/**
 * ¿Puede gestionar solicitudes de turno? Admin, supervisor (por rol o porque su
 * cargo contiene "supervisor", igual que requireRole) o nivel efectivo edit/full
 * en turnos-fijos o turnos-rotativos.
 */
export function canManageTurnRequests(
  user: { role: string; cargo?: string },
  levels: Record<string, string> = {},
): boolean {
  if (user.role === 'admin' || user.role === 'supervisor' || isSupervisorCargo(user.cargo)) return true
  return ['turnos-fijos', 'turnos-rotativos'].some((m) => levels[m] === 'edit' || levels[m] === 'full')
}

export type StatusAuthDecision =
  | { ok: true; mode: 'assignee' | 'manager_approval' | 'manager_on_behalf' | 'manager_other' }
  | { ok: false; status: 403; code: 'NOT_ASSIGNEE' | 'FORBIDDEN_STATUS'; message: string }

/**
 * Autorización de PATCH /turns/:id/status (§5.3).
 *  - Asignado: confirma o rechaza SU turno (sin entrada marcada). Otro estado: solo gestores.
 *  - No asignado y no gestor: NOT_ASSIGNEE.
 *  - Gestor: igual que hoy; si confirma/rechaza un turno ajeno sin entrada, queda "en nombre de".
 * `isManager` = admin, supervisor (rol o cargo) o módulo geolocalizacion/configuracion (canApprove).
 */
export function canChangeTurnStatus(params: {
  actor: { id: string; isManager: boolean }
  turn: Pick<Turn, 'assignedToUserId' | 'attendance'>
  estado: TurnStatus
}): StatusAuthDecision {
  const { actor, turn, estado } = params
  const hasCheckIn = Boolean(turn.attendance?.checkIn)
  const isAssignee = Boolean(turn.assignedToUserId) && turn.assignedToUserId === actor.id
  const decision = estado === 'confirmado' || estado === 'rechazado'

  if (!isAssignee) {
    if (!actor.isManager) {
      return { ok: false, status: 403, code: 'NOT_ASSIGNEE', message: 'Solo la persona asignada puede responder este turno.' }
    }
    if (decision && !hasCheckIn) return { ok: true, mode: 'manager_on_behalf' }
    if (decision) return { ok: true, mode: 'manager_approval' }
    return { ok: true, mode: 'manager_other' }
  }

  // Es el asignado.
  if (actor.isManager) {
    // Como hoy: un gestor asignado a su propio turno conserva todos sus poderes.
    return { ok: true, mode: decision && !hasCheckIn ? 'assignee' : decision ? 'manager_approval' : 'manager_other' }
  }
  if (!decision) {
    return { ok: false, status: 403, code: 'FORBIDDEN_STATUS', message: 'Solo puedes confirmar o rechazar tus turnos.' }
  }
  if (hasCheckIn) {
    return {
      ok: false, status: 403, code: 'FORBIDDEN_STATUS',
      message: estado === 'confirmado'
        ? 'Tu entrada ya está registrada; la aprobación la hace tu supervisor.'
        : 'Tu entrada ya está registrada; no puedes rechazar este turno.',
    }
  }
  return { ok: true, mode: 'assignee' }
}

// ── Vencimiento y recordatorio ───────────────────────────────────────────────

export type ExpiryResult =
  | { ok: true; startMs: number; expiresAt: string; reminderAt?: string }
  | { ok: false; code: 'TURN_TOO_SOON' | 'INVALID_TURN_TIME' }

/**
 * expiresAt por defecto: inicio − confirmHoursLimit; si cae antes de now + 30 min,
 * el inicio del turno. Uno pedido se acota al inicio. reminderAt: 50 % de la
 * ventana, solo si es de 2 h o más. El inicio se calcula en la zona de la empresa.
 */
export function computeExpiry(params: {
  fecha: string
  hora: string
  timezone?: string
  confirmHoursLimit?: number
  /** Minutos antes del inicio (turnos nuevos); manda sobre confirmHoursLimit. */
  confirmMinutesBefore?: number
  nowMs: number
  requestedExpiresAt?: string
}): ExpiryResult {
  const { fecha, hora, timezone, nowMs } = params
  const startMs = zonedTimeToMs(fecha, hora, timezone || 'America/Bogota')
  if (!Number.isFinite(startMs)) return { ok: false, code: 'INVALID_TURN_TIME' }
  if (startMs <= nowMs + MIN_LEAD_MS) return { ok: false, code: 'TURN_TOO_SOON' }
  let expiresMs: number
  if (params.requestedExpiresAt) {
    expiresMs = Math.min(Date.parse(params.requestedExpiresAt), startMs)
  } else {
    const minutes = params.confirmMinutesBefore && params.confirmMinutesBefore > 0
      ? params.confirmMinutesBefore
      : (params.confirmHoursLimit && params.confirmHoursLimit > 0 ? params.confirmHoursLimit : DEFAULT_CONFIRM_HOURS) * 60
    expiresMs = startMs - minutes * 60_000
    if (expiresMs < nowMs + MIN_EXPIRY_LEAD_MS) expiresMs = startMs
  }
  const window = expiresMs - nowMs
  const result: ExpiryResult = { ok: true, startMs, expiresAt: new Date(expiresMs).toISOString() }
  if (window >= REMINDER_MIN_WINDOW_MS) result.reminderAt = new Date(nowMs + Math.round(window / 2)).toISOString()
  return result
}

// ── Eventos ──────────────────────────────────────────────────────────────────

export function makeEvent(type: TurnRequestEvent['type'], at: string, extra: Partial<Omit<TurnRequestEvent, 'type' | 'at'>> = {}): TurnRequestEvent {
  const ev: TurnRequestEvent = { at, type }
  if (extra.via) ev.via = extra.via
  if (extra.byUserId) ev.byUserId = extra.byUserId
  if (extra.note) ev.note = extra.note.slice(0, 200)
  return ev
}

// ── Crear / reenviar ─────────────────────────────────────────────────────────

export type RequestChannelInput = 'whatsapp' | 'correo' | 'enlace'

export type CreateRequestsInput = {
  turnIds: string[]
  channels: RequestChannelInput[]
  requestedExpiresAt?: string
  message?: string
  resend: boolean
}

export type CreateRequestsContext = {
  companyId: string
  timezone?: string
  actor: { id: string; name?: string }
  nowMs: number
  /** ENABLE_WHATSAPP_TURNOS=true */
  whatsappEnabled: boolean
  /** Datos del trabajador para validar canales (consulta puntual). */
  getWorker(userId: string): Promise<{ id: string; nombreCompleto?: string; telefono?: string; correo?: string } | null>
  normalizePhone(raw: string): string
  appPublicUrl?: string
}

export type CreateRequestResult =
  | { turnId: string; ok: true; deduped: boolean; request: TurnRequestPublicView; publicUrl?: string }
  | { turnId: string; ok: false; error: { code: TurnRequestErrorCode; message: string } }

const fail = (turnId: string, code: TurnRequestErrorCode, message?: string): CreateRequestResult => ({
  turnId, ok: false, error: { code, message: message ?? TURN_REQUEST_ERROR_MESSAGES[code] },
})

/** Correo utilizable: válido y que no termine en .local (usuarios de ejemplo). */
export function isUsableEmail(email: unknown): email is string {
  return isValidEmail(email) && !String(email).trim().toLowerCase().endsWith('.local')
}

function publicLink(rid: string, attempt: number, base?: string): string | undefined {
  const url = (base ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(url)) return undefined
  return `${url}/turno/${deriveRequestToken(rid, attempt)}`
}

/** Crea (o reenvía) la solicitud de UN turno. Idempotente: repetir sin `resend` da `deduped`. */
export async function createTurnRequest(
  repo: TurnRequestRepo,
  ctx: CreateRequestsContext,
  turnId: string,
  input: CreateRequestsInput,
): Promise<CreateRequestResult> {
  const nowIso = new Date(ctx.nowMs).toISOString()
  for (let attempt = 0; attempt < 2; attempt++) {
    const turn = await repo.getTurn(turnId, ctx.companyId)
    if (!turn) return fail(turnId, 'TURN_NOT_FOUND')
    if (!turn.assignedToUserId) return fail(turnId, 'NO_ASSIGNEE')
    if (turn.attendance?.checkIn) return fail(turnId, 'TURN_STARTED')

    const prev = turn.request
    const prevStatus = prev ? effectiveStatus(prev, ctx.nowMs) : undefined

    // Idempotencia: ya hay una solicitud vigente.
    if (prev && !input.resend) {
      if (prevStatus === 'enviada') {
        const wantsLink = input.channels.includes('enlace')
        const link = wantsLink ? publicLink(prev.id, prev.attempt, ctx.appPublicUrl) : undefined
        if (wantsLink && !prev.channels.enlace) {
          await repo.cas({ turnId, companyId: ctx.companyId, requestId: prev.id, requestStatusIn: ['enviada'] }, { set: { 'request.channels.enlace': { sharedManually: true } } })
        }
        return { turnId, ok: true, deduped: true, request: toPublicView(prev, ctx.nowMs), ...(link ? { publicUrl: link } : {}) }
      }
      if (prevStatus === 'aceptada' || prevStatus === 'rechazada') return fail(turnId, 'ALREADY_RESPONDED')
    }

    // Estado del turno: pendiente/asignado; confirmado solo con reenvío; rechazado solo con reenvío (vuelve a asignado).
    const rejectedResend = turn.estado === 'rechazado' && input.resend
    if (turn.estado === 'confirmado' && !input.resend) return fail(turnId, 'ALREADY_CONFIRMED')
    if (!['pendiente', 'asignado', 'confirmado'].includes(turn.estado) && !rejectedResend) return fail(turnId, 'INVALID_STATE')

    const expiry = computeExpiry({
      fecha: turn.fecha, hora: turn.hora, timezone: ctx.timezone, confirmHoursLimit: turn.confirmHoursLimit, confirmMinutesBefore: turn.confirmMinutesBefore,
      nowMs: ctx.nowMs, requestedExpiresAt: input.requestedExpiresAt,
    })
    if (!expiry.ok) return fail(turnId, expiry.code === 'TURN_TOO_SOON' ? 'TURN_TOO_SOON' : 'INVALID_STATE')

    const worker = await ctx.getWorker(turn.assignedToUserId)
    if (!worker) return fail(turnId, 'NO_ASSIGNEE')

    // Canales
    const channels: TurnRequest['channels'] = {}
    const waTo = ctx.normalizePhone(worker.telefono ?? '')
    let anySendable = false
    if (input.channels.includes('whatsapp')) {
      if (ctx.whatsappEnabled && waTo) { channels.whatsapp = { status: 'pendiente', attempts: 0, nextAttemptAt: nowIso }; anySendable = true }
      else channels.whatsapp = { status: 'omitido', attempts: 0 }
    }
    if (input.channels.includes('correo')) {
      if (isUsableEmail(worker.correo)) { channels.correo = { status: 'pendiente', attempts: 0, nextAttemptAt: nowIso }; anySendable = true }
      else channels.correo = { status: 'omitido', attempts: 0 }
    }
    const wantsLink = input.channels.includes('enlace')
    if (wantsLink) channels.enlace = { sharedManually: true }
    if (!anySendable && !wantsLink) {
      return fail(turnId, 'NO_CHANNEL', `${worker.nombreCompleto ?? 'El trabajador'} no tiene teléfono ni correo válidos. Pide el enlace para compartirlo.`)
    }

    const rid = generateRequestId()
    const attemptNo = (prev?.attempt ?? 0) + 1
    const request: TurnRequest = {
      id: rid,
      status: 'enviada',
      attempt: attemptNo,
      sentAt: nowIso,
      sentByUserId: ctx.actor.id,
      ...(ctx.actor.name ? { sentByUserName: ctx.actor.name } : {}),
      expiresAt: expiry.expiresAt,
      ...(expiry.reminderAt ? { reminderAt: expiry.reminderAt } : {}),
      ...(input.message ? { message: input.message } : {}),
      channels,
      ...(channels.whatsapp?.status === 'pendiente' ? { waTo } : {}),
      events: [
        ...(prev?.events ?? []).slice(-29),
        makeEvent(prev ? 'reenviada' : 'enviada', nowIso, { byUserId: ctx.actor.id }),
      ],
    }

    // Token primero (hash único); si la escritura condicional falla, se retira.
    const token = deriveRequestToken(rid, attemptNo)
    const tokenHash = hashRequestToken(token)
    await repo.insertToken({
      tokenHash, turnId, requestId: rid, companyId: ctx.companyId,
      expiresAt: new Date(Date.parse(expiry.expiresAt) + TOKEN_TTL_AFTER_EXPIRY_MS), createdAt: new Date(ctx.nowMs),
    })
    const patch: RequestPatch = { set: { request, updatedAt: nowIso }, ...(rejectedResend ? { unset: ['rejectionReason'] } : {}) }
    if (rejectedResend) patch.set!.estado = 'asignado'
    const written = await repo.cas({
      turnId, companyId: ctx.companyId, prevRequestId: prev?.id ?? null, noCheckIn: true,
      estadoIn: [turn.estado],
    }, patch)
    if (!written) {
      await repo.deleteTokensByRequest(rid)
      continue // otro proceso cambió el turno: se relee una vez (puede resultar en deduped)
    }
    if (prev) await repo.deleteTokensByRequest(prev.id)
    const link = wantsLink ? publicLink(rid, attemptNo, ctx.appPublicUrl) : undefined
    return { turnId, ok: true, deduped: false, request: toPublicView(request, ctx.nowMs), ...(link ? { publicUrl: link } : {}) }
  }
  return fail(turnId, 'INVALID_STATE', 'El turno cambió mientras se enviaba la solicitud. Inténtalo de nuevo.')
}

export async function createTurnRequests(repo: TurnRequestRepo, ctx: CreateRequestsContext, input: CreateRequestsInput) {
  const results: CreateRequestResult[] = []
  for (const turnId of input.turnIds) results.push(await createTurnRequest(repo, ctx, turnId, input))
  const summary = {
    created: results.filter((r) => r.ok && !r.deduped).length,
    deduped: results.filter((r) => r.ok && r.deduped).length,
    failed: results.filter((r) => !r.ok).length,
  }
  return { results, summary }
}

// ── Responder ────────────────────────────────────────────────────────────────

export type Decision = 'aceptar' | 'rechazar'

export type ApplyResponseInput = {
  requestId: string
  decision: Decision
  via: TurnRequestVia
  reason?: string
  /** Quien responde (supervisor o app); en enlace/WhatsApp, vacío. */
  byUserId?: string
  byUserName?: string
  onBehalf?: boolean
  nowMs: number
  /** false cuando el llamador (PATCH /status) ya aplicó estado/novedad al turno. */
  applyTurnEffects: boolean
  /** Nota del evento (≤ 200), p. ej. "remitente no verificado". */
  note?: string
}

export type ApplyResponseResult =
  | { ok: true; deduped: boolean; status: 'aceptada' | 'rechazada'; respondedAt: string; turn: Turn }
  | { ok: false; code: 'NOT_FOUND' | 'EXPIRED' | 'CANCELLED' | 'ALREADY_RESPONDED' | 'INVALID_STATE'; status: 404 | 409 | 410 }

/** Desde qué estados puede responder cada vía (§3): enlace y WhatsApp solo desde 'enviada'. */
function allowedFrom(via: TurnRequestVia, decision: Decision): TurnRequestStatus[] {
  if (via === 'enlace' || via === 'whatsapp' || via === 'correo') return ['enviada']
  // app y supervisor: también desde 'vencida' (tarde) y el trabajador puede cambiar de opinión aceptada → rechazada
  return decision === 'rechazar' ? ['enviada', 'vencida', 'aceptada'] : ['enviada', 'vencida']
}

/**
 * Registra la respuesta del trabajador (o del supervisor en su nombre).
 * Idempotente: repetir la misma decisión sobre una solicitud ya respondida da `deduped`.
 */
export async function applyResponse(repo: TurnRequestRepo, input: ApplyResponseInput): Promise<ApplyResponseResult> {
  const nowIso = new Date(input.nowMs).toISOString()
  const target: 'aceptada' | 'rechazada' = input.decision === 'aceptar' ? 'aceptada' : 'rechazada'
  const reason = input.reason?.trim()

  for (let attempt = 0; attempt < 2; attempt++) {
    const turn = await repo.getTurnByRequestId(input.requestId)
    const req = turn?.request
    if (!turn || !req || req.id !== input.requestId) return { ok: false, code: 'NOT_FOUND', status: 404 }

    const status = effectiveStatus(req, input.nowMs)
    if (status === target) {
      // Misma decisión ya registrada
      return { ok: true, deduped: true, status: target, respondedAt: req.respondedAt ?? nowIso, turn }
    }
    if (status === 'aceptada' || status === 'rechazada') {
      if (!allowedFrom(input.via, input.decision).includes(status)) return { ok: false, code: 'ALREADY_RESPONDED', status: 409 }
    } else if (status === 'cancelada') {
      return { ok: false, code: 'CANCELLED', status: 410 }
    } else if (!allowedFrom(input.via, input.decision).includes(status)) {
      // 'vencida' para enlace/WhatsApp
      return { ok: false, code: 'EXPIRED', status: 410 }
    }

    const late = status === 'vencida' && (input.via === 'app' || input.via === 'supervisor')
    const set: Record<string, unknown> = {
      'request.status': target,
      'request.respondedAt': nowIso,
      'request.respondedVia': input.via,
      updatedAt: nowIso,
    }
    if (input.byUserId) set['request.respondedByUserId'] = input.byUserId
    if (input.onBehalf) set['request.onBehalf'] = true
    if (late) set['request.late'] = true
    if (input.decision === 'rechazar' && reason) set['request.reason'] = reason.slice(0, 500)
    // Aviso al supervisor que envió la solicitud: solo si rechazó el trabajador (no si lo registró el propio supervisor).
    if (target === 'rechazada' && !input.onBehalf && input.via !== 'supervisor') set['request.supervisorNotice'] = { status: 'pendiente', kind: 'rechazada' }

    // 'vencida' puede ser perezosa (en la base sigue 'enviada'): el filtro usa el estado REAL guardado.
    const filter: CasFilter = { requestId: input.requestId, requestStatusIn: [req.status] }
    // Al volver a responder se limpian los campos de una respuesta anterior que no se reescriben.
    const unset = ['request.onBehalf', 'request.late', 'request.reason', 'request.respondedByUserId'].filter((k) => !(k in set))

    const patch: RequestPatch = { set, unset, pushEvent: makeEvent(target === 'aceptada' ? 'aceptada' : 'rechazada', nowIso, { via: input.via, byUserId: input.byUserId, note: input.note ?? (late ? 'respuesta tardía' : input.onBehalf ? 'en nombre del trabajador' : undefined) }) }

    if (input.applyTurnEffects) {
      filter.estadoIn = [turn.estado]
      const hasCheckIn = Boolean(turn.attendance?.checkIn)
      if (input.decision === 'aceptar') {
        if ((turn.estado === 'pendiente' || turn.estado === 'asignado') && !hasCheckIn) { set.estado = 'confirmado'; filter.noCheckIn = true }
      } else if (!hasCheckIn && turn.estado !== 'finalizado' && turn.estado !== 'en_proceso' && turn.estado !== 'no_asistio') {
        filter.noCheckIn = true
        set.estado = 'rechazado'
        set.rejectionReason = reason ?? 'Sin motivo indicado.'
        const nov: TurnNovedad = {
          id: `nov-${input.nowMs}`,
          tipo: 'rechazo',
          descripcion: reason ?? 'Sin motivo indicado.',
          reportadoPor: input.byUserId ?? turn.assignedToUserId ?? 'trabajador',
          createdAt: nowIso,
        }
        const name = input.byUserName ?? (input.byUserId ? undefined : turn.assignedToUserName)
        if (name) nov.reportadoPorNombre = name
        patch.pushNovedad = nov
      }
    }

    const updated = await repo.cas(filter, patch)
    if (updated) {
      // Los tokens NO se borran: así repetir la misma decisión da `deduped` y un enlace ya usado
      // muestra "ya respondiste" en vez de "no existe". Los limpia el TTL de turnRequestTokens.
      return { ok: true, deduped: false, status: target, respondedAt: nowIso, turn: updated }
    }
    // Otro proceso cambió el turno/solicitud a la vez: se relee una vez.
  }
  return { ok: false, code: 'INVALID_STATE', status: 409 }
}

// ── Cancelar / vencer ────────────────────────────────────────────────────────

export type CancelReason = NonNullable<TurnRequest['cancelReason']>

/** Cancela la solicitud vigente (`enviada`) de un turno. Repetir sobre una `cancelada` es idempotente. */
export async function cancelRequest(
  repo: TurnRequestRepo,
  params: { turnId: string; companyId: string; reason: CancelReason; byUserId?: string; note?: string; nowMs: number; fromStatuses?: TurnRequestStatus[] },
): Promise<{ ok: true; turn: Turn; changed: boolean } | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; status: 404 | 409 }> {
  const nowIso = new Date(params.nowMs).toISOString()
  const turn = await repo.getTurn(params.turnId, params.companyId)
  if (!turn?.request) return { ok: false, code: 'NOT_FOUND', status: 404 }
  if (turn.request.status === 'cancelada') return { ok: true, turn, changed: false }
  // Una 'enviada' vencida (perezosa) también se puede cancelar: sigue 'enviada' en la base.
  const updated = await repo.cas(
    { turnId: params.turnId, companyId: params.companyId, requestId: turn.request.id, requestStatusIn: params.fromStatuses ?? ['enviada'] },
    {
      set: { 'request.status': 'cancelada', 'request.cancelReason': params.reason, updatedAt: nowIso },
      pushEvent: makeEvent('cancelada', nowIso, { byUserId: params.byUserId, note: params.note ?? params.reason }),
    },
  )
  if (!updated) {
    const again = await repo.getTurn(params.turnId, params.companyId)
    if (again?.request?.status === 'cancelada') return { ok: true, turn: again, changed: false }
    return { ok: false, code: 'INVALID_STATE', status: 409 }
  }
  await repo.deleteTokensByRequest(turn.request.id)
  return { ok: true, turn: updated, changed: true }
}

/**
 * Para reasignar o cambiar fecha/hora: la solicitud deja de valer. Si estaba `enviada` se cancela;
 * con `reasignado` u `horario_cambiado` también se cancelan las ya respondidas o vencidas (la
 * respuesta era de otra persona u otro horario y no debe seguir en el tablero). Nunca falla.
 * Devuelve el turno actualizado si hubo cambio.
 */
export async function cancelPendingRequestForTurn(
  repo: TurnRequestRepo,
  params: { turnId: string; companyId: string; reason: CancelReason; byUserId?: string; nowMs?: number },
): Promise<Turn | null> {
  try {
    const turn = await repo.getTurn(params.turnId, params.companyId)
    if (!turn?.request) return null
    const broad = params.reason === 'reasignado' || params.reason === 'horario_cambiado'
    const fromStatuses: TurnRequestStatus[] = broad ? ['enviada', 'vencida', 'rechazada', 'aceptada'] : ['enviada']
    const res = await cancelRequest(repo, { ...params, nowMs: params.nowMs ?? Date.now(), fromStatuses })
    if (res.ok && res.changed) return res.turn
    if (turn.request.status !== 'enviada') await repo.deleteTokensByRequest(turn.request.id)
    return null
  } catch (error) {
    console.warn('[turn-requests] No se pudo cancelar la solicitud del turno:', error instanceof Error ? error.message : 'error')
    return null
  }
}

/** Al borrar un turno: sus tokens dejan de valer. Nunca falla. */
export async function purgeRequestTokens(repo: TurnRequestRepo, turn: Pick<Turn, 'request'>): Promise<void> {
  try {
    if (turn.request?.id) await repo.deleteTokensByRequest(turn.request.id)
  } catch (error) {
    console.warn('[turn-requests] No se pudieron borrar los tokens del turno:', error instanceof Error ? error.message : 'error')
  }
}

/** Vence una solicitud (job o lectura). Condicional: si ya no está `enviada`, no hace nada. */
export async function expireRequest(repo: TurnRequestRepo, turn: Turn, nowMs: number): Promise<boolean> {
  const req = turn.request
  if (!req || req.status !== 'enviada') return false
  const nowIso = new Date(nowMs).toISOString()
  const updated = await repo.cas(
    { turnId: turn.id, requestId: req.id, requestStatusIn: ['enviada'], expiredBefore: nowIso },
    {
      set: { 'request.status': 'vencida', 'request.supervisorNotice': { status: 'pendiente', kind: 'vencida' } },
      pushEvent: makeEvent('vencida', nowIso),
    },
  )
  // El token se conserva hasta su TTL (7 días): el enlace vencido responde 410 "venció", no 404.
  return Boolean(updated)
}

/** Vence todas las solicitudes con `expiresAt` cumplido (máx. `limit`). Devuelve cuántas venció. */
export async function expireDueRequests(repo: TurnRequestRepo, nowMs: number, limit = 100): Promise<number> {
  const due = await repo.findDue(new Date(nowMs).toISOString(), limit)
  let n = 0
  for (const turn of due) if (await expireRequest(repo, turn, nowMs)) n++
  return n
}

// ── Tablero ──────────────────────────────────────────────────────────────────

const ATTENTION_EVENTS = new Set<TurnRequestEvent['type']>(['respuesta_ambigua', 'remitente_no_coincide', 'ayuda', 'canal_fallido'])

export type TurnRequestBoardItem = {
  turnId: string
  titulo: string
  fecha: string
  hora: string
  horaFin?: string
  locationNombre?: string
  assignedToUserId?: string
  assignedToUserName?: string
  estado: TurnStatus
  request: TurnRequestPublicView & { lastEvent?: TurnRequestEvent; needsAttention: boolean }
}

export function toBoardItem(turn: Turn, nowMs: number): TurnRequestBoardItem | null {
  const r = turn.request
  if (!r) return null
  const view = toPublicView(r, nowMs)
  const lastEvent = r.events?.[r.events.length - 1]
  const needsAttention = view.status === 'rechazada' || view.status === 'vencida' || Boolean(lastEvent && ATTENTION_EVENTS.has(lastEvent.type))
  return {
    turnId: turn.id,
    titulo: turn.titulo,
    fecha: turn.fecha,
    hora: turn.hora,
    ...(turn.horaFin ? { horaFin: turn.horaFin } : {}),
    ...(turn.locationNombre ? { locationNombre: turn.locationNombre } : {}),
    ...(turn.assignedToUserId ? { assignedToUserId: turn.assignedToUserId } : {}),
    ...(turn.assignedToUserName ? { assignedToUserName: turn.assignedToUserName } : {}),
    estado: turn.estado,
    request: { ...view, ...(lastEvent ? { lastEvent } : {}), needsAttention },
  }
}
