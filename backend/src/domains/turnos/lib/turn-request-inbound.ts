/**
 * Respuesta por WhatsApp ligada a la solicitud de turno (plan §6.3). Solo corre en el servidor principal
 * (el único que recibe mensajes). Se llama desde persistInbound dentro de un try/catch: NUNCA lanza.
 *
 * Reglas de emparejamiento, en orden:
 *  1. Botón con el id de la solicitud (`treq:<rid>:si|no|ayuda`).
 *  2. Mensaje citado (`stanzaId` = request.waMessageId) con texto reconocido.
 *  3. Única solicitud `enviada` del número (texto o id antiguo reconocido).
 * Ante ambigüedad NO se cambia nada. Un remitente que no coincide con el destino de la solicitud no la
 * responde. Los JID `@lid` se resuelven con `remoteJidAlt`.
 */
import type { Turn, TurnRequestEvent } from '../types.js'
import { applyResponse, effectiveStatus, makeEvent, type Decision } from './turn-requests.js'
import type { TurnRequestRepo } from './turn-requests-repo.js'

export type InboundIntent = 'si' | 'no' | 'ayuda'
export type MatchRule = 'boton' | 'citado' | 'unico_pendiente'
export type MatchResult = 'aplicada' | 'duplicada' | 'ambigua' | 'sin_coincidencia' | 'remitente_no_coincide'

export type TurnRequestMatch = { turnId?: string; requestId?: string; rule?: MatchRule; result: MatchResult; note?: string }

export type InboundMessage = {
  /** Empresa de la sesión que recibió el mensaje (null = sesión sin empresa). */
  companyId: string | null
  remoteJid: string | null | undefined
  remoteJidAlt?: string | null
  selectedRowId?: string | null
  body?: string | null
  quotedId?: string | null
}

export type InboundDeps = {
  repo: TurnRequestRepo
  nowMs: number
  /** Respuesta automática corta al trabajador. No debe lanzar (se ignoran sus errores). */
  reply(args: { companyId: string; sentByUserId: string; phone: string; text: string }): Promise<void>
}

export const BUTTON_ID_REGEX = /^treq:(treq_[A-Za-z0-9]{12}):(si|no|ayuda)$/

/** Dígitos del remitente: `@s.whatsapp.net` directo; `@lid` solo con `remoteJidAlt`; si no, null. */
export function resolveSenderPhone(remoteJid: string | null | undefined, remoteJidAlt?: string | null): string | null {
  const digits = (jid: string) => jid.split('@')[0].split(':')[0].replace(/\D/g, '')
  if (remoteJid?.endsWith('@s.whatsapp.net')) return digits(remoteJid) || null
  if (remoteJid?.endsWith('@lid') && remoteJidAlt?.endsWith('@s.whatsapp.net')) return digits(remoteJidAlt) || null
  return null
}

const SI = new Set(['1', 'si', 'acepto', 'confirmo', 'ok', 'listo'])
const NO = new Set(['2', 'no', 'no puedo'])
const AYUDA = new Set(['3', 'ayuda'])

/** Texto → intención (sin tildes, minúsculas, sin signos en los bordes). Cualquier otro texto: null. */
export function recognizeText(raw: string | null | undefined): InboundIntent | null {
  if (!raw) return null
  const t = raw.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/_/g, ' ').replace(/^[\s¡!¿?.,;:]+|[\s¡!¿?.,;:]+$/g, '').replace(/\s+/g, ' ')
  if (SI.has(t)) return 'si'
  if (NO.has(t)) return 'no'
  if (AYUDA.has(t)) return 'ayuda'
  return null
}

/** Ids antiguos: `turno_confirmacion:confirmo|no_puedo` y `custom:<id>:<opción>`. */
export function recognizeLegacyId(id: string | null | undefined): InboundIntent | null {
  if (!id) return null
  if (!(id.startsWith('turno_confirmacion:') || id.startsWith('custom:'))) return null
  return recognizeText(id.slice(id.lastIndexOf(':') + 1))
}

const REPLIES = {
  si: (t: Turn) => `✅ Registramos que asistirás a tu turno del ${t.fecha} ${t.hora}.`,
  no: 'Registramos que no puedes asistir. Si quieres, responde a este mensaje con el motivo.',
  ayuda: 'Avisamos a tu supervisor para que te contacte.',
  ambigua: 'Tienes varias solicitudes pendientes. Usa los botones del mensaje o el enlace de cada turno.',
  vencida: 'Esta solicitud ya venció. Comunícate con tu supervisor.',
}

const NO_REASON = 'Indicó por WhatsApp que no puede asistir.'

async function noteEvent(deps: InboundDeps, turn: Turn, type: TurnRequestEvent['type'], note?: string) {
  const at = new Date(deps.nowMs).toISOString()
  await deps.repo.cas(
    { turnId: turn.id, requestId: turn.request!.id },
    { pushEvent: makeEvent(type, at, { via: 'whatsapp', note }), set: { updatedAt: at } },
  )
}

/** Aplica una intención a la solicitud ya identificada. */
async function applyIntent(
  deps: InboundDeps, msg: InboundMessage, turn: Turn, intent: InboundIntent, rule: MatchRule, senderPhone: string | null,
): Promise<TurnRequestMatch> {
  const req = turn.request!
  const base = { turnId: turn.id, requestId: req.id, rule }
  const nowIso = new Date(deps.nowMs).toISOString()

  // Verificación del remitente (reglas 1 y 2; la 3 busca por teléfono).
  let note: string | undefined
  if (rule !== 'unico_pendiente') {
    if (senderPhone !== null && req.waTo && senderPhone !== req.waTo) {
      await noteEvent(deps, turn, 'remitente_no_coincide')
      return { ...base, result: 'remitente_no_coincide' }
    }
    // @lid sin alternativa: el id solo viaja en el mensaje enviado a ese número, así que se acepta marcado.
    if (senderPhone === null) note = 'remitente no verificado'
  }

  const sentBy = req.sentByUserId
  const reply = async (text: string) => {
    const phone = req.waTo ?? senderPhone
    if (!phone || !turn.companyId) return
    try { await deps.reply({ companyId: turn.companyId, sentByUserId: sentBy, phone, text }) } catch { /* mejor esfuerzo */ }
  }

  if (intent === 'ayuda') {
    if (effectiveStatus(req, deps.nowMs) !== 'enviada') return { ...base, result: 'sin_coincidencia', note: 'solicitud no vigente' }
    const last = req.events[req.events.length - 1]
    if (last?.type === 'ayuda' && deps.nowMs - Date.parse(last.at) < 10 * 60_000) return { ...base, result: 'duplicada', ...(note ? { note } : {}) }
    const updated = await deps.repo.cas(
      { turnId: turn.id, requestId: req.id, requestStatusIn: ['enviada'] },
      { pushEvent: makeEvent('ayuda', nowIso, { via: 'whatsapp', note }), set: { updatedAt: nowIso, 'request.supervisorNotice': { status: 'pendiente', kind: 'ayuda' } } },
    )
    if (!updated) return { ...base, result: 'duplicada' }
    await reply(REPLIES.ayuda)
    return { ...base, result: 'aplicada', ...(note ? { note } : {}) }
  }

  const decision: Decision = intent === 'si' ? 'aceptar' : 'rechazar'
  const res = await applyResponse(deps.repo, {
    requestId: req.id, decision, via: 'whatsapp', reason: decision === 'rechazar' ? NO_REASON : undefined,
    nowMs: deps.nowMs, applyTurnEffects: true, note,
  })
  if (res.ok) {
    // Duplicado: Baileys reentrega o el trabajador pulsó dos veces → no se reenvía la confirmación.
    if (res.deduped) return { ...base, result: 'duplicada', ...(note ? { note } : {}) }
    await reply(intent === 'si' ? REPLIES.si(res.turn) : REPLIES.no)
    return { ...base, result: 'aplicada', ...(note ? { note } : {}) }
  }
  if (res.code === 'EXPIRED') await reply(REPLIES.vencida)
  return { ...base, result: 'sin_coincidencia', note: res.code }
}

/**
 * Punto de entrada. Devuelve cómo se emparejó (para guardarlo en el mensaje entrante) o null si el mensaje
 * no es una respuesta a una solicitud. Nunca lanza.
 */
export async function handleTurnRequestInbound(deps: InboundDeps, msg: InboundMessage): Promise<TurnRequestMatch | null> {
  try {
    const senderPhone = resolveSenderPhone(msg.remoteJid, msg.remoteJidAlt)
    const sameCompany = (t: Turn | null) => (t && (msg.companyId === null || t.companyId === msg.companyId) ? t : null)

    // Regla 1: botón con el id de la solicitud
    const btn = msg.selectedRowId ? BUTTON_ID_REGEX.exec(msg.selectedRowId) : null
    if (btn) {
      const turn = sameCompany(await deps.repo.getTurnByRequestId(btn[1]))
      if (!turn?.request) return { requestId: btn[1], rule: 'boton', result: 'sin_coincidencia' }
      return await applyIntent(deps, msg, turn, btn[2] as InboundIntent, 'boton', senderPhone)
    }

    const intent = recognizeText(msg.body) ?? recognizeLegacyId(msg.selectedRowId)

    // Regla 2: mensaje citado
    if (msg.quotedId && intent) {
      const turn = sameCompany(await deps.repo.findByWaMessageId(msg.quotedId, msg.companyId))
      if (turn?.request) return await applyIntent(deps, msg, turn, intent, 'citado', senderPhone)
    }

    // Regla 3: única solicitud pendiente del número
    if (intent && senderPhone) {
      const pending = (await deps.repo.findPendingByPhone(msg.companyId, senderPhone))
        .filter((t) => t.request && effectiveStatus(t.request, deps.nowMs) === 'enviada')
      if (pending.length === 1) return await applyIntent(deps, msg, pending[0], intent, 'unico_pendiente', senderPhone)
      if (pending.length > 1) {
        for (const t of pending) await noteEvent(deps, t, 'respuesta_ambigua')
        const first = pending[0]
        try { await deps.reply({ companyId: first.companyId, sentByUserId: first.request!.sentByUserId, phone: senderPhone, text: REPLIES.ambigua }) } catch { /* mejor esfuerzo */ }
        return { rule: 'unico_pendiente', result: 'ambigua', note: `${pending.length} pendientes` }
      }
      return { rule: 'unico_pendiente', result: 'sin_coincidencia' }
    }
    return null
  } catch (error) {
    console.warn('[solicitudes] No se pudo emparejar la respuesta de WhatsApp:', error instanceof Error ? error.name : 'error')
    return null
  }
}
