import { messageFor } from './errors.js'
import { parseAddress, parseAddressList } from './address.js'
import { htmlToText } from './html.js'
import type {
  EmailAddress, EmailErrorCode, EmailFailure, EmailMessage, NormalizedEmail, ProviderCapabilities,
} from './types.js'

const KEY_RE = /^[A-Za-z0-9:_.-]{8,128}$/
const TAG_RE = /^[A-Za-z0-9_-]{1,50}$/
const MAX_BODY = 1024 * 1024
const MAX_ATTACHMENTS = 10

export type ValidationResult = { ok: true; value: NormalizedEmail } | { ok: false; failure: EmailFailure }

function fail(code: EmailErrorCode, detail: string): ValidationResult {
  return { ok: false, failure: { code, kind: 'permanent', message: messageFor(code), detail } }
}

/** Nombre de archivo seguro: sin rutas, sin saltos de línea, ≤ 120 caracteres. */
export function sanitizeFilename(name: unknown): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f"<>:|?*]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120)
  return cleaned || 'adjunto'
}

function dedupe(list: EmailAddress[]): EmailAddress[] {
  const seen = new Set<string>()
  return list.filter((a) => {
    const k = a.email.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Valida y normaliza un mensaje ANTES de llamar a cualquier adaptador.
 * `from` y `defaultReplyTo` salen de la configuración, nunca del mensaje.
 */
export function validateMessage(
  msg: EmailMessage,
  caps: ProviderCapabilities,
  ctx: { from: EmailAddress; defaultReplyTo?: EmailAddress },
): ValidationResult {
  if (!msg || typeof msg !== 'object') return fail('INVALID_MESSAGE', 'mensaje vacío')

  const to = parseAddressList(msg.to)
  const cc = parseAddressList(msg.cc)
  const bcc = parseAddressList(msg.bcc)
  const bad = [...to.invalid, ...cc.invalid, ...bcc.invalid]
  if (bad.length > 0) return fail('INVALID_RECIPIENT', `dirección no válida (${bad.length})`)
  const toList = dedupe(to.list)
  if (toList.length === 0) return fail('INVALID_RECIPIENT', 'falta al menos un destinatario')
  const toKeys = new Set(toList.map((a) => a.email.toLowerCase()))
  const ccList = dedupe(cc.list).filter((a) => !toKeys.has(a.email.toLowerCase()))
  const ccKeys = new Set(ccList.map((a) => a.email.toLowerCase()))
  const bccList = dedupe(bcc.list).filter((a) => !toKeys.has(a.email.toLowerCase()) && !ccKeys.has(a.email.toLowerCase()))
  if (toList.length + ccList.length + bccList.length > caps.maxRecipients) {
    return fail('TOO_MANY_RECIPIENTS', `máximo ${caps.maxRecipients} destinatarios`)
  }

  let replyTo: EmailAddress | undefined = ctx.defaultReplyTo
  if (msg.replyTo !== undefined) {
    const r = typeof msg.replyTo === 'string' || typeof msg.replyTo === 'object' ? parseAddress(msg.replyTo) : null
    if (!r) return fail('INVALID_RECIPIENT', 'replyTo no válido')
    replyTo = r
  }

  if (typeof msg.subject !== 'string') return fail('INVALID_MESSAGE', 'asunto requerido')
  if (/[\r\n]/.test(msg.subject)) return fail('INVALID_MESSAGE', 'el asunto no puede tener saltos de línea')
  const subject = msg.subject.trim()
  if (subject.length < 1 || subject.length > 200) return fail('INVALID_MESSAGE', 'el asunto debe tener entre 1 y 200 caracteres')

  const hasHtml = typeof msg.html === 'string' && msg.html.trim() !== ''
  const hasText = typeof msg.text === 'string' && msg.text.trim() !== ''
  if (!hasHtml && !hasText) return fail('INVALID_MESSAGE', 'falta html o text')
  if ((hasHtml && msg.html!.length > MAX_BODY) || (hasText && msg.text!.length > MAX_BODY)) {
    return fail('INVALID_MESSAGE', 'el cuerpo supera 1 MB')
  }
  const text = hasText ? msg.text! : htmlToText(msg.html!)

  if (msg.idempotencyKey !== undefined && !(typeof msg.idempotencyKey === 'string' && KEY_RE.test(msg.idempotencyKey))) {
    return fail('INVALID_MESSAGE', 'idempotencyKey no válida')
  }

  const tags: Record<string, string> = {}
  const rawTags = msg.tags ?? {}
  const entries = Object.entries(rawTags)
  if (entries.length > 5) return fail('INVALID_MESSAGE', 'máximo 5 tags')
  for (const [k, v] of entries) {
    if (!TAG_RE.test(k) || typeof v !== 'string' || !TAG_RE.test(v)) return fail('INVALID_MESSAGE', 'tag no válido')
    tags[k] = v
  }
  tags.category = String(msg.category ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50)

  const atts = msg.attachments ?? []
  if (atts.length > MAX_ATTACHMENTS) return fail('ATTACHMENTS_TOO_LARGE', `máximo ${MAX_ATTACHMENTS} adjuntos`)
  let total = 0
  const attachments: NormalizedEmail['attachments'] = []
  for (const a of atts) {
    if (!a || (typeof a.content !== 'string' && !Buffer.isBuffer(a.content))) return fail('INVALID_MESSAGE', 'adjunto sin contenido')
    const content = Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content, 'base64')
    total += content.length
    if (total > caps.maxAttachmentBytes) return fail('ATTACHMENTS_TOO_LARGE', `adjuntos > ${caps.maxAttachmentBytes} bytes`)
    attachments.push({
      filename: sanitizeFilename(a.filename),
      content,
      ...(a.contentType && /^[\w.+-]+\/[\w.+-]+$/.test(a.contentType) ? { contentType: a.contentType } : {}),
    })
  }

  return {
    ok: true,
    value: {
      from: ctx.from,
      to: toList,
      cc: ccList,
      bcc: bccList,
      ...(replyTo ? { replyTo } : {}),
      subject,
      ...(hasHtml ? { html: msg.html } : {}),
      text,
      attachments,
      ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
      tags,
    },
  }
}
