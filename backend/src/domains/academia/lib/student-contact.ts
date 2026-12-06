/**
 * Datos de contacto del alumno y de su acudiente (lógica pura, sin BD).
 * La usan el alta y edición de personas (A5) y la importación masiva (A3).
 */
import type { Acudiente, Parentesco } from '../types.js'

const PARENTESCOS: Parentesco[] = ['madre', 'padre', 'tutor', 'abuelo', 'hermano', 'otro']
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Normaliza un teléfono a solo dígitos con indicativo (formato de wa.me).
 *  - 10 dígitos que empiezan por 3 (celular de Colombia) → "57" + número.
 *  - 12 dígitos que empiezan por 57 → igual.
 *  - Con "+" inicial: de 8 a 15 dígitos → se acepta sin el "+".
 *  - Cualquier otro caso → null.
 */
export function normalizePhone(input: unknown, defaultCountry = '57'): string | null {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const conMas = raw.startsWith('+')
  const digits = raw.replace(/\D/g, '')
  if (conMas) return digits.length >= 8 && digits.length <= 15 ? digits : null
  if (defaultCountry === '57') {
    if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`
    if (digits.length === 12 && digits.startsWith('57')) return digits
    return null
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null
}

export function isValidEmail(value: unknown): boolean {
  const v = String(value ?? '').trim()
  return v.length > 0 && v.length <= 120 && EMAIL_RE.test(v)
}

export function normalizeParentesco(value: unknown): Parentesco | undefined {
  const v = String(value ?? '').trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
  if (!v) return undefined
  if ((PARENTESCOS as string[]).includes(v)) return v as Parentesco
  if (v === 'mama' || v === 'mamá') return 'madre'
  if (v === 'papa' || v === 'papá') return 'padre'
  if (v === 'abuela') return 'abuelo'
  if (v === 'hermana') return 'hermano'
  if (v === 'tutora' || v === 'acudiente') return 'tutor'
  return 'otro'
}

export type SanitizeResult = { value?: Acudiente | null; error?: string; campo?: string }

/**
 * Valida el acudiente que llega del cliente.
 *  - `null` → borrar (value: null).
 *  - `undefined` o vacío → sin cambio (value: undefined).
 *  - Sin nombre pero con teléfono o correo → error.
 */
export function sanitizeAcudiente(raw: unknown): SanitizeResult {
  if (raw === null) return { value: null }
  if (raw === undefined || raw === '') return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Acudiente no válido.', campo: 'acudiente' }
  const r = raw as Record<string, unknown>
  const nombre = String(r.nombre ?? '').trim().slice(0, 120)
  const telRaw = String(r.telefono ?? '').trim()
  const correoRaw = String(r.correo ?? '').trim()
  if (!nombre && !telRaw && !correoRaw) return { value: null }
  if (!nombre) return { error: 'El acudiente necesita nombre.', campo: 'acudiente.nombre' }
  if (nombre.length < 2) return { error: 'El nombre del acudiente es muy corto.', campo: 'acudiente.nombre' }
  const out: Acudiente = { nombre }
  const parentesco = normalizeParentesco(r.parentesco)
  if (parentesco) out.parentesco = parentesco
  if (telRaw) {
    const tel = normalizePhone(telRaw)
    if (!tel) return { error: 'Teléfono del acudiente no válido.', campo: 'acudiente.telefono' }
    out.telefono = tel
  }
  if (correoRaw) {
    if (!isValidEmail(correoRaw)) return { error: 'Correo del acudiente no válido.', campo: 'acudiente.correo' }
    out.correo = correoRaw.toLowerCase()
  }
  return { value: out }
}

/** AAAA-MM-DD válido, no futuro y no anterior a 1900. Devuelve la fecha o null. */
export function parseFechaNacimiento(s: unknown, hoyISO = new Date().toISOString().slice(0, 10)): string | null {
  const v = String(s ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const [y, m, d] = v.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  if (y < 1900 || v > hoyISO) return null
  return v
}

/** ¿Es menor de 18 años en `hoyISO`? El día del cumpleaños 18 ya no lo es. */
export function esMenorDeEdad(fechaNacimiento: string, hoyISO = new Date().toISOString().slice(0, 10)): boolean {
  const [y, m, d] = fechaNacimiento.split('-').map(Number)
  const [hy, hm, hd] = hoyISO.split('-').map(Number)
  let edad = hy - y
  if (hm < m || (hm === m && hd < d)) edad--
  return edad < 18
}
