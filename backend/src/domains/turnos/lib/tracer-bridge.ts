/**
 * Validación pura del puente de trazabilidad de Klock (`PUT /settings/tracer-features`, ADR 0011).
 * La lista de claves editables por el admin vive en trazabilidad (`ADMIN_TRACER_KEYS`); aquí solo se clasifica
 * el cuerpo en errores o en el parche aplicable.
 */
import {
  ADMIN_TRACER_KEYS, isAdminTracerKey, isRootOnlyTracerKey, type AdminTracerKey,
} from '../../trazabilidad/lib/tracer-features-admin.js'

export const MAX_EMAILS = 5
export const MAX_EMAIL_LENGTH = 254
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/

export type EmailListResult =
  | { ok: true; value: string }
  | { ok: false; invalid: string[]; message: string }

/** 'a@b.co, c@d.co' → lista normalizada ('a@b.co, c@d.co'). Vacío vacía el campo. Máx. 5 correos de ≤ 254 caracteres. */
export function parseEmailList(input: string): EmailListResult {
  const parts = input.split(/[,;]/).map((e) => e.trim()).filter(Boolean)
  const invalid = parts.filter((e) => e.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(e))
  if (invalid.length) return { ok: false, invalid, message: `Revisa estos correos: ${invalid.join(', ')}.` }
  if (parts.length > MAX_EMAILS) return { ok: false, invalid: [], message: `Puedes poner hasta ${MAX_EMAILS} correos.` }
  return { ok: true, value: parts.join(', ') }
}

export type TracerPutError = {
  ok: false
  status: 400 | 403
  code: 'INVALID_BODY' | 'INVALID_EMAIL' | 'ROOT_ONLY_FEATURE'
  message: string
  details?: Record<string, unknown>
}
export type TracerPutPlan = {
  ok: true
  features: Partial<Record<AdminTracerKey, boolean>>
  emailTo?: string
  ignoredKeys: string[]
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function validateTracerPut(body: unknown): TracerPutPlan | TracerPutError {
  const bad = (message: string): TracerPutError => ({ ok: false, status: 400, code: 'INVALID_BODY', message })
  if (body !== undefined && body !== null && !isPlainObject(body)) return bad('El cuerpo de la petición no es válido.')
  const { features, emailTo } = (body ?? {}) as Record<string, unknown>
  if (features !== undefined && features !== null && !isPlainObject(features)) return bad('El cuerpo de la petición no es válido.')

  const plan: TracerPutPlan = { ok: true, features: {}, ignoredKeys: [] }
  const rootOnly: string[] = []
  for (const [key, value] of Object.entries((features ?? {}) as Record<string, unknown>)) {
    if (isRootOnlyTracerKey(key)) { rootOnly.push(key); continue }
    if (!isAdminTracerKey(key)) { plan.ignoredKeys.push(key); continue }
    if (typeof value !== 'boolean') return bad('Los valores deben ser verdadero o falso.')
    plan.features[key] = value
  }
  if (emailTo !== undefined && emailTo !== null) {
    if (typeof emailTo !== 'string') return bad('El correo destinatario debe ser texto.')
    const parsed = parseEmailList(emailTo)
    if (!parsed.ok) return { ok: false, status: 400, code: 'INVALID_EMAIL', message: parsed.message, details: { invalid: parsed.invalid } }
    plan.emailTo = parsed.value
  }
  if (rootOnly.length) {
    return {
      ok: false, status: 403, code: 'ROOT_ONLY_FEATURE',
      message: 'Esta opción solo la cambia el administrador del sistema.', details: { keys: rootOnly },
    }
  }
  return plan
}

export { ADMIN_TRACER_KEYS }
