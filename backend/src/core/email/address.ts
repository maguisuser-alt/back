import type { EmailAddress, EmailAddressInput } from './types.js'
export { maskEmail } from './errors.js'

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/

/** Dirección simple `local@dominio.tld`: ≤ 254 caracteres, sin espacios, comas, <> ni saltos de línea. */
export function isValidEmail(email: unknown): email is string {
  if (typeof email !== 'string') return false
  if (email.length === 0 || email.length > 254) return false
  if (!EMAIL_RE.test(email)) return false
  const [local] = email.split('@')
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  return true
}

/** Dominio en minúsculas; el local-part se conserva. */
export function normalizeEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at < 0) return email.trim()
  return `${email.slice(0, at).trim()}@${email.slice(at + 1).trim().toLowerCase()}`
}

/** Nombre visible seguro: sin \r \n " < > ni caracteres de control. */
export function cleanDisplayName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\r\n"<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
  return cleaned || undefined
}

/**
 * Parsea 'a@b.com', 'Nombre <a@b.com>' o { email, name }. Devuelve null si no es válida.
 */
export function parseAddress(input: EmailAddressInput): EmailAddress | null {
  if (typeof input === 'string') {
    const m = /^\s*"?([^"<>]*?)"?\s*<([^<>]+)>\s*$/.exec(input)
    const email = (m ? m[2] : input).trim()
    if (!isValidEmail(email)) return null
    const name = m ? cleanDisplayName(m[1]) : undefined
    return name ? { email: normalizeEmail(email), name } : { email: normalizeEmail(email) }
  }
  if (input && typeof input === 'object' && typeof input.email === 'string') {
    const email = input.email.trim()
    if (!isValidEmail(email)) return null
    const name = cleanDisplayName(input.name)
    return name ? { email: normalizeEmail(email), name } : { email: normalizeEmail(email) }
  }
  return null
}

/** Separa una cadena por comas fuera de <...> y comillas. */
export function splitAddressList(s: string): string[] {
  const out: string[] = []
  let cur = ''
  let inAngle = false
  let inQuote = false
  for (const ch of s) {
    if (ch === '"') inQuote = !inQuote
    else if (ch === '<' && !inQuote) inAngle = true
    else if (ch === '>' && !inQuote) inAngle = false
    if (ch === ',' && !inAngle && !inQuote) { out.push(cur); cur = '' } else cur += ch
  }
  out.push(cur)
  return out.map((x) => x.trim()).filter(Boolean)
}

/**
 * Normaliza una entrada (string con comas, dirección o arreglo) a una lista.
 * Devuelve { list, invalid } con las entradas no válidas para poder rechazar.
 */
export function parseAddressList(input: EmailAddressInput | EmailAddressInput[] | undefined): { list: EmailAddress[]; invalid: string[] } {
  const list: EmailAddress[] = []
  const invalid: string[] = []
  if (input == null) return { list, invalid }
  const items = Array.isArray(input) ? input : [input]
  for (const item of items) {
    const parts = typeof item === 'string' ? splitAddressList(item) : [item]
    for (const part of parts) {
      const a = parseAddress(part)
      if (a) list.push(a)
      else invalid.push(typeof part === 'string' ? part.slice(0, 40) : 'objeto')
    }
  }
  return { list, invalid }
}

/** Formato "Nombre <correo>" (o solo el correo). */
export function formatAddress(a: EmailAddress): string {
  return a.name ? `${a.name} <${a.email}>` : a.email
}
