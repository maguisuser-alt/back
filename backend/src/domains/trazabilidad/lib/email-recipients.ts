/**
 * Destinatarios escritos a mano en el modal "Enviar por correo" de Tracer. Función pura.
 * Separadores: coma, punto y coma, espacio o salto de línea. Sin repetidos; máximo MAX_RECIPIENTS.
 */
export const MAX_RECIPIENTS = 10

const EMAIL_RE = /^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()"]{2,}$/

export type RecipientsResult = { ok: true; list: string[] } | { ok: false; code: 'NO_RECIPIENTS' | 'INVALID_EMAIL' | 'TOO_MANY_RECIPIENTS'; message: string; invalid?: string[] }

export function parseRecipients(raw: unknown): RecipientsResult {
  const parts = (Array.isArray(raw) ? raw.map(String).join(',') : typeof raw === 'string' ? raw : '')
    .split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean)
  const list = [...new Set(parts)]
  if (!list.length) return { ok: false, code: 'NO_RECIPIENTS', message: 'Escribe al menos un correo.' }
  const invalid = list.filter((e) => e.length > 254 || !EMAIL_RE.test(e))
  if (invalid.length) return { ok: false, code: 'INVALID_EMAIL', message: `Correo no válido: ${invalid.slice(0, 3).join(', ')}.`, invalid }
  if (list.length > MAX_RECIPIENTS) return { ok: false, code: 'TOO_MANY_RECIPIENTS', message: `Máximo ${MAX_RECIPIENTS} correos por envío.` }
  return { ok: true, list }
}
