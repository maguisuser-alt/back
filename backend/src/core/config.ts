import { createHmac, hkdfSync } from 'node:crypto'
/**
 * Configuración central de secretos.
 *
 * Reglas:
 * - JWT_SECRET: en producción (NODE_ENV=production) es OBLIGATORIA y el proceso
 *   no arranca sin ella (render.yaml la declara). En desarrollo se usa un valor
 *   de desarrollo con un aviso.
 * - ROOT_PASSWORD: ya no hay contraseña por defecto en el código. Sin la
 *   variable, el login root queda DESHABILITADO (responde 503 ROOT_DISABLED).
 */

export const isProduction = (): boolean => process.env.NODE_ENV === 'production'

const DEV_JWT_SECRET = 'ommex-dev-secret'
const warned = new Set<string>()

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(message)
}

/** Secreto de firma de los JWT de turnos y academia. */
export function getJwtSecret(): string {
  const value = process.env.JWT_SECRET?.trim()
  if (value) return value
  if (isProduction()) {
    throw new Error(
      '[config] Falta la variable de entorno JWT_SECRET en producción. '
      + 'Defínela en Render → Environment (render.yaml la declara con sync:false). El servidor no arranca sin ella.',
    )
  }
  warnOnce('JWT_SECRET', '[config] JWT_SECRET no definida: se usa un secreto de DESARROLLO. No usar así en producción.')
  return DEV_JWT_SECRET
}

/** Secreto de los QR firmados de academia (QR_SECRET o, si falta, JWT_SECRET). */
export function getQrSecret(): string {
  return process.env.QR_SECRET?.trim() || getJwtSecret()
}

export type RootCredentials = { username: string; password: string } | null

/**
 * Credenciales root desde ROOT_USERNAME / ROOT_PASSWORD.
 * Devuelve null (login root deshabilitado) si ROOT_PASSWORD no está definida.
 */
export function getRootCredentials(scope: string): RootCredentials {
  const password = process.env.ROOT_PASSWORD
  if (!password) {
    warnOnce(`ROOT_PASSWORD:${scope}`, `[${scope}] ROOT_PASSWORD no está definida: el login root está DESHABILITADO. Defínela en Render → Environment.`)
    return null
  }
  return { username: process.env.ROOT_USERNAME || 'root', password }
}

/** Token opcional para llamadas administrativas máquina a máquina (cron externo, scripts). */
export function getAdminToken(): string | null {
  return process.env.ADMIN_TOKEN?.trim() || null
}

/** Paso 1 de la migración del login de Tracer: mantener /auth/session sin credenciales (default true). */
export function isLegacyTracerSessionEnabled(): boolean {
  return (process.env.TRAZABILIDAD_LEGACY_SESSION ?? 'true').trim().toLowerCase() !== 'false'
}

/**
 * Clave para llamadas internas servidor→servidor (p. ej. trazabilidad reenvía a
 * /turnos/api/whatsapp-turnos). Se deriva de JWT_SECRET, así que todas las
 * instancias que comparten el secreto la conocen y no hay que configurar nada.
 */
export function getInternalServiceKey(): string {
  return createHmac('sha256', getJwtSecret()).update('ommex-internal-service-v1').digest('base64url')
}

/**
 * Clave (32 bytes) para derivar los tokens de los enlaces públicos de solicitud
 * de turno (ADR 0005): HKDF-SHA256 de JWT_SECRET con info fija. Los dos
 * servidores comparten JWT_SECRET, así que derivan el mismo token. Rotar
 * JWT_SECRET invalida los enlaces vigentes.
 */
export function getTurnRequestLinkKey(): Buffer {
  return Buffer.from(hkdfSync('sha256', getJwtSecret(), Buffer.alloc(0), 'klock-turn-request-link', 32))
}

/** Interruptor general de solicitudes de turno (por defecto encendido). */
export function isTurnRequestsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TURN_REQUESTS_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
}
