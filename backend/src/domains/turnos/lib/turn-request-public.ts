/**
 * Lógica del enlace público /turno/:token (ADR 0005, §5.2). Sin sesión: la única credencial es el
 * token (256 bits, un solo uso, caduca, se revoca al cancelar o reenviar). Devuelve SOLO datos mínimos
 * (Ley 1581): primer nombre, fecha, hora, sede y empresa.
 */
import type { Turn, TurnRequestStatus } from '../types.js'
import { hashRequestToken, isValidTokenFormat } from './turn-request-token.js'
import { applyResponse, effectiveStatus, type Decision } from './turn-requests.js'
import type { TokenDoc, TurnRequestRepo } from './turn-requests-repo.js'

export type PublicTurnRequestView = {
  status: TurnRequestStatus
  canRespond: boolean
  expiresAt: string
  respondedAt?: string
  decision?: Decision
  turno: { titulo: string; fecha: string; hora: string; horaFin?: string; sede?: string }
  persona: { nombre: string }
  empresa: { nombre: string }
}

export type PublicResult = { status: number; body: Record<string, unknown> }

export const MSG = {
  NOT_FOUND: 'El enlace no es válido. Pide a tu supervisor que te envíe uno nuevo.',
  EXPIRED: 'Este enlace venció. Comunícate con tu supervisor.',
  CANCELLED: 'Esta solicitud fue cancelada o reemplazada por una nueva.',
  INVALID_DECISION: 'Elige aceptar o rechazar.',
  REASON_REQUIRED: 'Cuéntanos el motivo (mínimo 3 caracteres).',
  TOO_MANY_ATTEMPTS: 'Demasiados intentos. Espera unos minutos.',
} as const

const decisionOf = (s: TurnRequestStatus): Decision | undefined => (s === 'aceptada' ? 'aceptar' : s === 'rechazada' ? 'rechazar' : undefined)
const firstName = (full?: string) => (full ?? '').trim().split(/\s+/)[0] || ''

export type PublicDeps = {
  repo: TurnRequestRepo
  getCompanyName(companyId: string): Promise<string>
  now(): number
}

type Resolved = { token: TokenDoc; turn: Turn; hash: string } | PublicResult

async function resolve(deps: PublicDeps, rawToken: unknown): Promise<Resolved> {
  // Formato inválido: 404 SIN tocar la base.
  if (!isValidTokenFormat(rawToken)) return { status: 404, body: { code: 'NOT_FOUND', message: MSG.NOT_FOUND } }
  const hash = hashRequestToken(rawToken)
  const token = await deps.repo.findToken(hash)
  if (!token) return { status: 404, body: { code: 'NOT_FOUND', message: MSG.NOT_FOUND } }
  const turn = await deps.repo.getTurn(token.turnId)
  if (!turn || turn.companyId !== token.companyId || !turn.request) return { status: 404, body: { code: 'NOT_FOUND', message: MSG.NOT_FOUND } }
  // La solicitud fue reemplazada por otra (reenviada): este token ya no vale.
  if (turn.request.id !== token.requestId) return { status: 410, body: { code: 'CANCELLED', message: MSG.CANCELLED } }
  return { token, turn, hash }
}

const isResult = (r: Resolved): r is PublicResult => 'body' in r

function turnoOf(turn: Turn) {
  return { titulo: turn.titulo, fecha: turn.fecha, hora: turn.hora, ...(turn.horaFin ? { horaFin: turn.horaFin } : {}), ...(turn.locationNombre ? { sede: turn.locationNombre } : {}) }
}

export async function getPublicRequest(deps: PublicDeps, rawToken: unknown): Promise<PublicResult> {
  const r = await resolve(deps, rawToken)
  if (isResult(r)) return r
  const { token, turn } = r
  const req = turn.request!
  const status = effectiveStatus(req, deps.now())
  if (status === 'cancelada') return { status: 410, body: { code: 'CANCELLED', message: MSG.CANCELLED } }
  if (status === 'vencida') return { status: 410, body: { code: 'EXPIRED', message: MSG.EXPIRED, turno: turnoOf(turn) } }
  const view: PublicTurnRequestView = {
    status,
    canRespond: status === 'enviada' && !token.usedAt,
    expiresAt: req.expiresAt,
    turno: turnoOf(turn),
    persona: { nombre: firstName(turn.assignedToUserName) },
    empresa: { nombre: await deps.getCompanyName(turn.companyId) },
  }
  const decision = token.usedDecision ?? decisionOf(status)
  if (decision) view.decision = decision
  if (req.respondedAt) view.respondedAt = req.respondedAt
  return { status: 200, body: view }
}

const already = (status: TurnRequestStatus): PublicResult => ({
  status: 409,
  body: {
    code: 'ALREADY_RESPONDED',
    message: `Ya respondiste esta solicitud (${status === 'aceptada' ? 'Acepto' : 'No puedo'}). Si necesitas cambiarla, habla con tu supervisor.`,
  },
})

export async function respondPublicRequest(deps: PublicDeps, rawToken: unknown, body: unknown): Promise<PublicResult> {
  if (!isValidTokenFormat(rawToken)) return { status: 404, body: { code: 'NOT_FOUND', message: MSG.NOT_FOUND } }
  const b = (body && typeof body === 'object' ? body : {}) as { decision?: unknown; reason?: unknown }
  if (b.decision !== 'aceptar' && b.decision !== 'rechazar') return { status: 400, body: { code: 'INVALID_DECISION', message: MSG.INVALID_DECISION } }
  const decision = b.decision as Decision
  let reason: string | undefined
  if (decision === 'rechazar') {
    reason = typeof b.reason === 'string' ? b.reason.trim() : ''
    if (reason.length < 3) return { status: 400, body: { code: 'REASON_REQUIRED', message: MSG.REASON_REQUIRED } }
    if (reason.length > 500) return { status: 400, body: { code: 'INVALID_BODY', message: 'El motivo admite como máximo 500 caracteres.' } }
  }

  const r = await resolve(deps, rawToken)
  if (isResult(r)) return r
  const { token, turn, hash } = r
  const nowMs = deps.now()
  const req = turn.request!
  const status = effectiveStatus(req, nowMs)
  const target: 'aceptada' | 'rechazada' = decision === 'aceptar' ? 'aceptada' : 'rechazada'

  if (status === 'cancelada') return { status: 410, body: { code: 'CANCELLED', message: MSG.CANCELLED } }
  if (status === 'vencida') return { status: 410, body: { code: 'EXPIRED', message: MSG.EXPIRED, turno: turnoOf(turn) } }
  if (status === 'aceptada' || status === 'rechazada') {
    // Mismo toque repetido con este enlace → deduped; otra decisión u otra vía → 409.
    if (status === target && token.usedAt && token.usedDecision === decision) {
      return { status: 200, body: { status: target, respondedAt: req.respondedAt ?? new Date(nowMs).toISOString(), deduped: true } }
    }
    return already(status)
  }

  // Un solo uso: marca atómica del token ANTES de aplicar la respuesta.
  const marked = await deps.repo.markTokenUsed(hash, decision, new Date(nowMs))
  if (!marked) {
    // Otro toque (o dispositivo) lo usó justo antes.
    const again = await deps.repo.findToken(hash)
    if (again?.usedDecision === decision) {
      const t2 = await deps.repo.getTurn(token.turnId)
      return { status: 200, body: { status: target, respondedAt: t2?.request?.respondedAt ?? new Date(nowMs).toISOString(), deduped: true } }
    }
    return already(target === 'aceptada' ? 'rechazada' : 'aceptada')
  }

  const applied = await applyResponse(deps.repo, {
    requestId: req.id, decision, via: 'enlace', reason, nowMs, applyTurnEffects: true,
  })
  if (applied.ok) return { status: 200, body: { status: applied.status, respondedAt: applied.respondedAt, deduped: applied.deduped } }

  // No se aplicó (venció, se canceló o ya tenía otra respuesta): se libera el enlace para no "quemarlo" sin efecto.
  await deps.repo.revertTokenUsed(hash).catch(() => {})
  if (applied.code === 'EXPIRED') return { status: 410, body: { code: 'EXPIRED', message: MSG.EXPIRED, turno: turnoOf(turn) } }
  if (applied.code === 'CANCELLED') return { status: 410, body: { code: 'CANCELLED', message: MSG.CANCELLED } }
  if (applied.code === 'NOT_FOUND') return { status: 404, body: { code: 'NOT_FOUND', message: MSG.NOT_FOUND } }
  return already(status === 'enviada' ? (target === 'aceptada' ? 'rechazada' : 'aceptada') : target)
}
