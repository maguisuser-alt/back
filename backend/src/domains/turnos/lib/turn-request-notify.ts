/**
 * Despacho de las solicitudes de turno: WhatsApp, correo, recordatorio y aviso al supervisor.
 *
 * Cada canal se RECLAMA de forma atómica (pendiente → enviando) para que los dos servidores no
 * envíen lo mismo dos veces; un reclamo caduca a los 2 min. Backoff 1 → 5 → 15 min y máximo 3
 * intentos (§6.1). Las dependencias (almacén, envíos, lectura de datos) se inyectan para probarlo.
 * NUNCA se registran teléfonos, correos ni tokens: solo ids de turno/solicitud.
 */
import type { Company, Location, Turn, TurnRequest, TurnRequestChannelName, User } from '../types.js'
import type { EmailMessage, SendEmailResult } from '../../../core/email/types.js'
import { turnRequestTemplate, turnRequestUpdateTemplate } from './email-templates/turn-request.js'
import { buildPublicUrl, deriveRequestToken } from './turn-request-token.js'
import { isUsableEmail, makeEvent } from './turn-requests.js'
import type { TurnRequestRepo } from './turn-requests-repo.js'

export const MAX_CHANNEL_ATTEMPTS = 3
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000]
export const CLAIM_STALE_MS = 2 * 60_000
export const WHATSAPP_MAX_PER_RUN = 20
export const WHATSAPP_DELAY_MS = 2_000

export const REQUEST_BUTTONS = (rid: string) => [
  { id: `treq:${rid}:si`, text: 'Acepto' },
  { id: `treq:${rid}:no`, text: 'No puedo' },
  { id: `treq:${rid}:ayuda`, text: 'Necesito ayuda' },
]

/** Datos necesarios para armar un mensaje (consulta puntual de usuario, empresa y sede). */
export type RequestContext = {
  company: Pick<Company, 'id' | 'nombre'> & { timezone?: string }
  worker: Pick<User, 'id' | 'nombreCompleto' | 'cargo' | 'telefono' | 'correo'> | null
  sender: Pick<User, 'id' | 'nombreCompleto' | 'correo'> | null
  location: Pick<Location, 'nombre' | 'latitud' | 'longitud' | 'direccion'> | null
}

export type WhatsAppSendArgs = {
  companyId: string
  senderUserId: string | undefined
  phone: string
  turn: Turn
  request: TurnRequest
  context: RequestContext
  respuestaUrl: string | undefined
  reminder: boolean
}

export type NotifyDeps = {
  repo: TurnRequestRepo
  loadContext(turn: Turn): Promise<RequestContext>
  sendEmail(msg: EmailMessage): Promise<SendEmailResult>
  sendWhatsApp(args: WhatsAppSendArgs): Promise<{ sent: boolean; id?: string | null; reason?: string }>
  /** Usuario cuya sesión de WhatsApp está abierta para esta empresa (undefined = la de la empresa); null = ninguna. */
  whatsappSender(companyId: string, preferredUserId: string): string | undefined | null
  appPublicUrl?: string
  sleep?(ms: number): Promise<void>
  log?(msg: string): void
}

// ── Formato ──────────────────────────────────────────────────────────────────

export function firstName(full?: string): string {
  return (full ?? '').trim().split(/\s+/)[0] || 'Hola'
}

export function formatTurnDate(fecha: string): string {
  const [y, m, d] = fecha.split('-').map(Number)
  if (!y || !m || !d) return fecha
  return new Intl.DateTimeFormat('es-CO', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)))
}

export function formatDeadline(iso: string, timezone = 'America/Bogota'): string {
  try {
    return new Intl.DateTimeFormat('es-CO', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: timezone }).format(new Date(iso))
  } catch {
    return iso
  }
}

export const turnHorario = (t: Pick<Turn, 'hora' | 'horaFin'>) => (t.horaFin ? `${t.hora} - ${t.horaFin}` : t.hora)

/**
 * Variables de la plantilla de la solicitud (WhatsApp y recordatorio). GET /whatsapp-turnos/turn-template?for=request
 * usa esta MISMA función para la vista previa, así lo que ve el supervisor es lo que recibe el trabajador.
 * `link` es alias de `respuesta` (plantillas de empresa escritas con {link}); fecha y nombre van con el mismo
 * formato que el correo (fecha legible y primer nombre).
 */
const limiteIso = (turn: Turn): string | undefined =>
  (turn.request && turn.request.status !== 'cancelada' ? turn.request.expiresAt : undefined)
  ?? (turn.confirmMinutesBefore ? turn.confirmedDeadline : undefined)

export function buildTurnTemplateVars(turn: Turn, ctx: RequestContext, respuestaUrl?: string) {
  const loc = ctx.location
  const mapa = loc?.latitud && loc?.longitud ? `https://maps.google.com/?q=${loc.latitud},${loc.longitud}` : (loc?.direccion ?? '')
  return {
    nombre: ctx.worker?.nombreCompleto?.trim() ? firstName(ctx.worker.nombreCompleto) : '',
    cargo: ctx.worker?.cargo,
    fecha: formatTurnDate(turn.fecha),
    hora: turnHorario(turn),
    ubicacion: turn.locationNombre ?? loc?.nombre ?? '',
    mapa,
    link: respuestaUrl ?? '',
    respuesta: respuestaUrl ?? '',
    // Hora límite: la de la citación; antes de enviarla (vista previa), la del turno si la exige.
    limite: limiteIso(turn) ? formatDeadline(limiteIso(turn)!, ctx.company.timezone) : '',
  }
}

export const requestLink = (req: Pick<TurnRequest, 'id' | 'attempt'>, base?: string): string | undefined =>
  buildPublicUrl(deriveRequestToken(req.id, req.attempt), base ? { APP_PUBLIC_URL: base } as NodeJS.ProcessEnv : process.env) ?? undefined

// ── Resultado de un canal ────────────────────────────────────────────────────

type SendOutcome = { ok: true; messageId?: string | null } | { ok: false; retryable: boolean; error: string }

const safeError = (text: string) => text.replace(/[\r\n]+/g, ' ').slice(0, 200)

async function recordChannelResult(deps: NotifyDeps, claimed: Turn, name: TurnRequestChannelName, outcome: SendOutcome, nowMs: number): Promise<void> {
  const req = claimed.request!
  const prev = req.channels[name]
  const attempts = (prev?.attempts ?? 0) + 1
  const base = `request.channels.${name}`
  const nowIso = new Date(nowMs).toISOString()
  const filter = { turnId: claimed.id, requestId: req.id, channelStatusIs: { name, status: 'enviando' } }
  if (outcome.ok) {
    const set: Record<string, unknown> = { [`${base}.status`]: 'enviado', [`${base}.attempts`]: attempts, [`${base}.sentAt`]: nowIso }
    if (outcome.messageId) set[`${base}.messageId`] = outcome.messageId
    if (name === 'whatsapp' && outcome.messageId) set['request.waMessageId'] = outcome.messageId
    await deps.repo.cas(filter, { set, unset: [`${base}.nextAttemptAt`, `${base}.claimedAt`, `${base}.error`] })
    return
  }
  const exhausted = !outcome.retryable || attempts >= MAX_CHANNEL_ATTEMPTS
  if (exhausted) {
    await deps.repo.cas(filter, {
      set: { [`${base}.status`]: 'fallido', [`${base}.attempts`]: attempts, [`${base}.error`]: safeError(outcome.error) },
      unset: [`${base}.nextAttemptAt`, `${base}.claimedAt`],
      pushEvent: makeEvent('canal_fallido', nowIso, { note: `${name}: ${safeError(outcome.error)}` }),
    })
    return
  }
  await deps.repo.cas(filter, {
    set: {
      [`${base}.status`]: 'pendiente', [`${base}.attempts`]: attempts, [`${base}.error`]: safeError(outcome.error),
      [`${base}.nextAttemptAt`]: new Date(nowMs + BACKOFF_MS[attempts - 1]).toISOString(),
    },
    unset: [`${base}.claimedAt`],
  })
}

async function claimChannel(deps: NotifyDeps, turn: Turn, name: TurnRequestChannelName, nowMs: number): Promise<Turn | null> {
  const nowIso = new Date(nowMs).toISOString()
  return deps.repo.cas(
    {
      turnId: turn.id, requestId: turn.request!.id, requestStatusIn: ['enviada'],
      channelClaimable: { name, nowIso, staleIso: new Date(nowMs - CLAIM_STALE_MS).toISOString() },
    },
    { set: { [`request.channels.${name}.status`]: 'enviando', [`request.channels.${name}.claimedAt`]: nowIso } },
  )
}

// ── Correo al trabajador ─────────────────────────────────────────────────────

async function sendRequestEmail(deps: NotifyDeps, turn: Turn, kind: 'solicitud' | 'recordatorio'): Promise<SendOutcome> {
  const req = turn.request!
  const ctx = await deps.loadContext(turn)
  const worker = ctx.worker
  if (!worker || !isUsableEmail(worker.correo)) return { ok: false, retryable: false, error: 'El trabajador no tiene un correo válido.' }
  const rendered = turnRequestTemplate({
    nombre: firstName(worker.nombreCompleto),
    fecha: formatTurnDate(turn.fecha),
    hora: turnHorario(turn),
    sede: turn.locationNombre ?? ctx.location?.nombre ?? 'tu sede',
    empresa: ctx.company.nombre,
    url: requestLink(req, deps.appPublicUrl),
    limite: formatDeadline(req.expiresAt, ctx.company.timezone),
    recordatorio: kind === 'recordatorio',
  })
  const res = await deps.sendEmail({
    category: 'turnos.turn-request',
    to: { email: worker.correo, name: worker.nombreCompleto },
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: `treq-${req.id}-${req.attempt}-${kind}`,
    tags: { kind },
  })
  if (res.ok) return { ok: true, messageId: res.messageId }
  return { ok: false, retryable: res.error.kind === 'retryable', error: res.error.message }
}

/** Despacha el correo de las solicitudes pendientes (los dos servidores; el reclamo evita duplicados). */
export async function dispatchEmailBatch(deps: NotifyDeps, nowMs: number, limit = 50): Promise<number> {
  const nowIso = new Date(nowMs).toISOString()
  const candidates = await deps.repo.findJobCandidates('correo', nowIso, new Date(nowMs - CLAIM_STALE_MS).toISOString(), limit)
  let sent = 0
  for (const turn of candidates) {
    const claimed = await claimChannel(deps, turn, 'correo', nowMs)
    if (!claimed) continue
    let outcome: SendOutcome
    try { outcome = await sendRequestEmail(deps, claimed, 'solicitud') } catch (e) {
      outcome = { ok: false, retryable: true, error: 'Error inesperado al enviar el correo.' }
      deps.log?.(`[solicitudes] correo ${claimed.request!.id}: ${e instanceof Error ? e.name : 'error'}`)
    }
    await recordChannelResult(deps, claimed, 'correo', outcome, Date.now())
    if (outcome.ok) sent++
  }
  return sent
}

// ── WhatsApp (solo el servidor principal) ────────────────────────────────────

/** Despacha el WhatsApp de las solicitudes pendientes: máx. 20 por pasada y 2 s entre mensajes. */
export async function dispatchWhatsAppBatch(deps: NotifyDeps, nowMs: number, limit = WHATSAPP_MAX_PER_RUN): Promise<number> {
  const nowIso = new Date(nowMs).toISOString()
  const candidates = await deps.repo.findJobCandidates('whatsapp', nowIso, new Date(nowMs - CLAIM_STALE_MS).toISOString(), limit)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let sent = 0
  for (const turn of candidates) {
    if (sent >= limit) break
    const req = turn.request!
    // Sin sesión abierta no se gasta un intento: se reintenta en la siguiente pasada.
    const sender = deps.whatsappSender(turn.companyId, req.sentByUserId)
    if (sender === null) continue
    const claimed = await claimChannel(deps, turn, 'whatsapp', nowMs)
    if (!claimed) continue
    const claimedReq = claimed.request!
    let outcome: SendOutcome
    try {
      const context = await deps.loadContext(claimed)
      const phone = claimedReq.waTo || context.worker?.telefono || ''
      if (!phone) outcome = { ok: false, retryable: false, error: 'El trabajador no tiene teléfono.' }
      else {
        const r = await deps.sendWhatsApp({
          companyId: claimed.companyId, senderUserId: sender, phone, turn: claimed, request: claimedReq, context,
          respuestaUrl: requestLink(claimedReq, deps.appPublicUrl), reminder: false,
        })
        outcome = r.sent ? { ok: true, messageId: r.id } : { ok: false, retryable: false, error: r.reason ?? 'No se pudo enviar el WhatsApp.' }
      }
    } catch (e) {
      outcome = { ok: false, retryable: true, error: 'No se pudo enviar el WhatsApp (sesión no disponible).' }
      deps.log?.(`[solicitudes] whatsapp ${claimedReq.id}: ${e instanceof Error ? e.name : 'error'}`)
    }
    await recordChannelResult(deps, claimed, 'whatsapp', outcome, Date.now())
    if (outcome.ok) { sent++; await sleep(WHATSAPP_DELAY_MS) }
  }
  return sent
}

/** Cuántas solicitudes tienen WhatsApp por despachar (para responder el "despertar" del respaldo). */
export async function countWhatsAppPending(deps: Pick<NotifyDeps, 'repo'>, nowMs: number): Promise<number> {
  return (await deps.repo.findJobCandidates('whatsapp', new Date(nowMs).toISOString(), new Date(nowMs - CLAIM_STALE_MS).toISOString(), 100)).length
}

// ── Recordatorio (solo el principal) ─────────────────────────────────────────

/** Un solo recordatorio por solicitud: se marca `reminderSentAt` aunque falle algún canal. */
export async function sendRemindersBatch(deps: NotifyDeps, nowMs: number, limit = 20): Promise<number> {
  const nowIso = new Date(nowMs).toISOString()
  const candidates = await deps.repo.findJobCandidates('reminder', nowIso, nowIso, limit)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let done = 0
  for (const turn of candidates) {
    const claimed = await deps.repo.cas(
      { turnId: turn.id, requestId: turn.request!.id, requestStatusIn: ['enviada'], reminderDue: { nowIso } },
      { set: { 'request.reminderSentAt': nowIso }, pushEvent: makeEvent('recordatorio', nowIso) },
    )
    if (!claimed) continue
    const req = claimed.request!
    done++
    try {
      if (req.channels.whatsapp?.status === 'enviado') {
        const sender = deps.whatsappSender(claimed.companyId, req.sentByUserId)
        if (sender !== null) {
          const context = await deps.loadContext(claimed)
          const phone = req.waTo || context.worker?.telefono || ''
          if (phone) {
            await deps.sendWhatsApp({ companyId: claimed.companyId, senderUserId: sender, phone, turn: claimed, request: req, context, respuestaUrl: requestLink(req, deps.appPublicUrl), reminder: true })
            await sleep(WHATSAPP_DELAY_MS)
          }
        }
      }
    } catch (e) { deps.log?.(`[solicitudes] recordatorio whatsapp ${req.id}: ${e instanceof Error ? e.name : 'error'}`) }
    try {
      if (req.channels.correo?.status === 'enviado') await sendRequestEmail(deps, claimed, 'recordatorio')
    } catch (e) { deps.log?.(`[solicitudes] recordatorio correo ${req.id}: ${e instanceof Error ? e.name : 'error'}`) }
  }
  return done
}

// ── Aviso al supervisor que envió la solicitud ───────────────────────────────

/** Correo al que envió la solicitud cuando se rechaza, vence o piden ayuda. `aceptada` no genera correo. */
export async function sendSupervisorNotices(deps: NotifyDeps, nowMs: number, limit = 20): Promise<number> {
  const nowIso = new Date(nowMs).toISOString()
  const staleIso = new Date(nowMs - CLAIM_STALE_MS).toISOString()
  const candidates = await deps.repo.findJobCandidates('notice', nowIso, staleIso, limit)
  let sent = 0
  for (const turn of candidates) {
    const claimed = await deps.repo.cas(
      { turnId: turn.id, requestId: turn.request!.id, noticeClaimable: { staleIso } },
      { set: { 'request.supervisorNotice.status': 'enviando', 'request.supervisorNotice.claimedAt': nowIso } },
    )
    if (!claimed) continue
    const req = claimed.request!
    const notice = req.supervisorNotice!
    const finish = (status: 'enviado' | 'omitido' | 'pendiente', attempts?: number) =>
      deps.repo.cas(
        { turnId: claimed.id, requestId: req.id },
        {
          set: {
            'request.supervisorNotice.status': status,
            ...(status === 'enviado' ? { 'request.supervisorNotice.sentAt': new Date().toISOString() } : {}),
            ...(attempts !== undefined ? { 'request.supervisorNotice.attempts': attempts } : {}),
          },
          unset: ['request.supervisorNotice.claimedAt'],
        },
      )
    try {
      // Una solicitud cancelada (reasignada o con otro horario) ya no necesita aviso.
      if (req.status === 'cancelada' || !notice.kind) { await finish('omitido'); continue }
      const ctx = await deps.loadContext(claimed)
      if (!ctx.sender || !isUsableEmail(ctx.sender.correo)) { await finish('omitido'); continue }
      const rendered = turnRequestUpdateTemplate({
        kind: notice.kind,
        trabajador: ctx.worker?.nombreCompleto ?? claimed.assignedToUserName ?? 'El trabajador',
        fecha: formatTurnDate(claimed.fecha),
        hora: turnHorario(claimed),
        sede: claimed.locationNombre ?? ctx.location?.nombre ?? '',
        motivo: notice.kind === 'rechazada' ? req.reason : undefined,
      })
      const res = await deps.sendEmail({
        category: 'turnos.turn-request-update',
        to: { email: ctx.sender.correo, name: ctx.sender.nombreCompleto },
        subject: rendered.subject, html: rendered.html, text: rendered.text,
        idempotencyKey: `treq-${req.id}-${req.attempt}-${notice.kind}`,
        tags: { kind: notice.kind },
      })
      if (res.ok) { await finish('enviado'); sent++; continue }
      const attempts = (notice.attempts ?? 0) + 1
      if (res.error.kind === 'retryable' && attempts < MAX_CHANNEL_ATTEMPTS) await finish('pendiente', attempts)
      else await finish('omitido', attempts)
    } catch (e) {
      deps.log?.(`[solicitudes] aviso ${req.id}: ${e instanceof Error ? e.name : 'error'}`)
      const attempts = (notice.attempts ?? 0) + 1
      await finish(attempts < MAX_CHANNEL_ATTEMPTS ? 'pendiente' : 'omitido', attempts).catch(() => {})
    }
  }
  return sent
}
