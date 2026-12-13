/**
 * Envío de archivos generados en el navegador (Excel/CSV/PDF) por WhatsApp — POST /whatsapp-web/send-file.
 * Funciones PURAS (validación, destino permitido, máscara) y límite/auditoría con almacén inyectable (Mongo).
 *
 * Reglas:
 *  - Tope 10 MB decodificado (413 FILE_TOO_LARGE).
 *  - Solo xlsx / csv / pdf; el MIME debe ser coherente con la extensión y, en xlsx/pdf, con el contenido
 *    (415 UNSUPPORTED_FILE).
 *  - Destino: el configurado de la empresa; si el cliente indica otro (`to`), debe ser uno de los destinos
 *    configurados (whatsappDestinations / whatsappTo) o, solo para admin/root, un número o grupo bien formado.
 *  - 10 envíos por usuario por hora (contados en Mongo: valen para los dos servidores).
 *  - Auditoría: quién, cuándo, destino ENMASCARADO, nombre y tamaño. Nunca el contenido.
 */
import { createHash } from 'node:crypto'

export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const MAX_SENDS_PER_HOUR = 10
export const MAX_CAPTION_CHARS = 1000

type Kind = 'xlsx' | 'csv' | 'pdf'
const MIME_BY_KIND: Record<Kind, readonly string[]> = {
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  // Los navegadores a veces etiquetan el CSV como Excel antiguo.
  csv: ['text/csv', 'application/csv', 'application/vnd.ms-excel'],
  pdf: ['application/pdf'],
}
export const ALLOWED_EXTENSIONS = Object.keys(MIME_BY_KIND)

export type FileCheck =
  | { ok: true; buffer: Buffer; fileName: string; mimetype: string; size: number }
  | { ok: false; status: 400 | 413 | 415; code: 'INVALID_BODY' | 'FILE_TOO_LARGE' | 'UNSUPPORTED_FILE'; message: string }

const bad = (status: 400 | 413 | 415, code: 'INVALID_BODY' | 'FILE_TOO_LARGE' | 'UNSUPPORTED_FILE', message: string): FileCheck =>
  ({ ok: false, status, code, message })

/** Nombre seguro: sin rutas ni caracteres de control, máx. 120 caracteres. */
export function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '').trim()
  return base.slice(-120)
}

export function validateFilePayload(body: Record<string, unknown> | undefined): FileCheck {
  const b = body ?? {}
  if (typeof b.base64 !== 'string' || !b.base64.trim()) return bad(400, 'INVALID_BODY', '"base64" es requerido.')
  if (typeof b.fileName !== 'string' || !b.fileName.trim()) return bad(400, 'INVALID_BODY', '"fileName" es requerido.')
  if (typeof b.mimetype !== 'string' || !b.mimetype.trim()) return bad(400, 'INVALID_BODY', '"mimetype" es requerido.')
  if (b.caption !== undefined && b.caption !== null && typeof b.caption !== 'string') return bad(400, 'INVALID_BODY', '"caption" debe ser texto.')
  if (typeof b.caption === 'string' && b.caption.length > MAX_CAPTION_CHARS) {
    return bad(400, 'INVALID_BODY', `"caption" admite hasta ${MAX_CAPTION_CHARS} caracteres.`)
  }

  const fileName = sanitizeFileName(b.fileName)
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
  if (!fileName || !(ext in MIME_BY_KIND)) {
    return bad(415, 'UNSUPPORTED_FILE', 'Solo se pueden enviar archivos Excel (.xlsx), CSV (.csv) o PDF (.pdf).')
  }
  const mimetype = b.mimetype.trim().toLowerCase().split(';')[0].trim()
  if (!MIME_BY_KIND[ext as Kind].includes(mimetype)) {
    return bad(415, 'UNSUPPORTED_FILE', 'El tipo de archivo no coincide con su extensión.')
  }

  // Quita el prefijo "data:…;base64," si el cliente lo dejó y los saltos de línea.
  const raw = b.base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
  // Tamaño antes de decodificar: no se reserva memoria para archivos enormes.
  const estimated = Math.floor((raw.length * 3) / 4)
  if (estimated > MAX_FILE_BYTES + 3) {
    return bad(413, 'FILE_TOO_LARGE', 'El archivo supera el máximo de 10 MB para enviarlo por WhatsApp.')
  }
  if (raw.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return bad(400, 'INVALID_BODY', '"base64" no es válido.')
  const buffer = Buffer.from(raw, 'base64')
  if (buffer.length === 0) return bad(400, 'INVALID_BODY', 'El archivo está vacío.')
  if (buffer.length > MAX_FILE_BYTES) return bad(413, 'FILE_TOO_LARGE', 'El archivo supera el máximo de 10 MB para enviarlo por WhatsApp.')

  // Contenido coherente con el tipo declarado.
  const startsWith = (s: string) => buffer.subarray(0, s.length).toString('latin1') === s
  if (ext === 'xlsx' && !startsWith('PK')) return bad(415, 'UNSUPPORTED_FILE', 'El contenido no corresponde a un archivo Excel (.xlsx).')
  if (ext === 'pdf' && !startsWith('%PDF')) return bad(415, 'UNSUPPORTED_FILE', 'El contenido no corresponde a un PDF.')
  if (ext === 'csv' && buffer.subarray(0, 4096).includes(0)) return bad(415, 'UNSUPPORTED_FILE', 'El contenido no corresponde a un CSV de texto.')

  return { ok: true, buffer, fileName, mimetype, size: buffer.length }
}

// ── Destino ─────────────────────────────────────────────────────────────────
const GROUP_RE = /^\d{5,}(-\d+)?@g\.us$/i

/** Forma canónica para comparar: JID de grupo en minúsculas, o solo dígitos de un número. */
export function normalizeDestination(to: string): string {
  const t = to.trim()
  if (/@g\.us$/i.test(t)) return t.toLowerCase()
  if (/@s\.whatsapp\.net$/i.test(t)) return t.split('@')[0].replace(/\D/g, '')
  return t.replace(/[\s()+-]/g, '')
}

/** ¿Es un número (7 a 15 dígitos, formato E.164 sin '+') o un JID de grupo? */
export function isWellFormedDestination(to: string): boolean {
  const n = normalizeDestination(to)
  return GROUP_RE.test(n) || /^\d{7,15}$/.test(n)
}

export type DestinationResult =
  | { ok: true; to: string }
  | { ok: false; status: 400 | 403; code: 'NO_DESTINATION' | 'DESTINATION_NOT_ALLOWED'; message: string }

/**
 * `configured`: destinos de la empresa (el primero es el predeterminado).
 * Sin `requested` → el predeterminado. Con `requested` → debe ser uno configurado o, si el usuario es
 * admin/root, un número/grupo bien formado.
 */
export function resolveDestination(requested: unknown, configured: readonly string[], isAdmin: boolean): DestinationResult {
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    return { ok: false, status: 400, code: 'NO_DESTINATION', message: '"to" debe ser texto.' }
  }
  if (!wanted) {
    const first = configured[0]
    if (!first) return { ok: false, status: 400, code: 'NO_DESTINATION', message: 'No hay destino de WhatsApp configurado para esta empresa.' }
    return { ok: true, to: first }
  }
  const norm = normalizeDestination(wanted)
  const match = configured.find((c) => normalizeDestination(c) === norm)
  if (match) return { ok: true, to: match }
  if (isAdmin && isWellFormedDestination(wanted)) return { ok: true, to: norm }
  return {
    ok: false, status: 403, code: 'DESTINATION_NOT_ALLOWED',
    message: 'Ese destino no está permitido. Usa uno de los destinos configurados de la empresa.',
  }
}

/** Destinos configurados de un documento de company_settings (compatibles con datos viejos). */
export function configuredDestinations(doc: Record<string, unknown> | null): string[] {
  const out: string[] = []
  const list = Array.isArray(doc?.whatsappDestinations) ? (doc!.whatsappDestinations as unknown[]) : []
  for (const d of list) {
    const to = d && typeof d === 'object' ? (d as Record<string, unknown>).to : undefined
    if (typeof to === 'string' && to.trim()) out.push(to.trim())
  }
  const legacy = typeof doc?.whatsappTo === 'string' ? doc.whatsappTo.trim() : ''
  if (legacy && !out.some((o) => normalizeDestination(o) === normalizeDestination(legacy))) out.push(legacy)
  return out
}

/** Destino enmascarado para la auditoría: no se guarda el número completo. */
export function maskDestination(to: string): string {
  const n = normalizeDestination(to)
  if (/@g\.us$/.test(n)) return `grupo•••${n.split('@')[0].slice(-4)}`
  return n.length <= 4 ? '•••' : `${'•'.repeat(Math.min(n.length - 3, 6))}${n.slice(-3)}`
}

/** Huella corta del archivo para evitar duplicados por doble clic (no es el contenido). */
export function fileDigest(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16)
}

// ── Límite por hora + auditoría ─────────────────────────────────────────────
export type SendAuditEntry = {
  companyId: string
  userId: string
  userName: string
  role: string
  at: Date
  to: string          // enmascarado
  fileName: string
  mimetype: string
  size: number
  status: 'pending' | 'sent' | 'failed' | 'deduped' | 'rejected'
  messageId?: string | null
}

export type SendAuditStore = {
  /** Inserta la reserva y devuelve cuántos envíos válidos (pending/sent) lleva el usuario en la ventana, ya contando este. */
  reserve(entry: SendAuditEntry, windowStart: Date): Promise<{ id: string; count: number; oldestAt: Date | null }>
  finish(id: string, patch: Partial<Pick<SendAuditEntry, 'status' | 'messageId'>>): Promise<void>
}

export type Reservation =
  | { ok: true; id: string }
  | { ok: false; retryAfterSec: number }

export async function reserveSend(
  store: SendAuditStore, entry: Omit<SendAuditEntry, 'status' | 'at'>, now: Date = new Date(),
  limit = MAX_SENDS_PER_HOUR, windowMs = 3_600_000,
): Promise<Reservation> {
  const windowStart = new Date(now.getTime() - windowMs)
  const r = await store.reserve({ ...entry, at: now, status: 'pending' }, windowStart)
  if (r.count > limit) {
    await store.finish(r.id, { status: 'rejected' })
    const oldest = r.oldestAt ?? now
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((oldest.getTime() + windowMs - now.getTime()) / 1000)) }
  }
  return { ok: true, id: r.id }
}
