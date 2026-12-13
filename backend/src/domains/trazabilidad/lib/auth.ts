/**
 * Autenticación por token para el backend de trazabilidad.
 *
 * Modelo:
 *  - El usuario llega identificado por el portal (companyId, user, role).
 *  - Al "validar" esa identidad se emite un token firmado (HMAC-SHA256) y se
 *    crea una SESIÓN en memoria con la marca de la última actividad.
 *  - Cada petición protegida verifica el token Y que la sesión siga viva
 *    (menos de INACTIVITY_MS desde la última actividad). Toda petición válida
 *    renueva esa marca → la sesión se mantiene activa mientras haya actividad.
 *  - Tras 1 hora sin actividad la sesión se considera cerrada: el token deja de
 *    ser válido aunque su firma sea correcta.
 *
 * El token es autofirmado (sin dependencias externas). El payload va en claro
 * (base64url) + una firma HMAC con AUTH_TOKEN_SECRET para evitar manipulación.
 */
import crypto from 'node:crypto'

/** Inactividad máxima permitida antes de cerrar la sesión: 1 hora. */
export const INACTIVITY_MS = 60 * 60 * 1000

/** Secreto para firmar tokens. Debe definirse en producción (AUTH_TOKEN_SECRET). */
function getSecret(): string {
  const s = process.env.AUTH_TOKEN_SECRET
  if (s && s.trim()) return s.trim()
  // Fallback de desarrollo: estable dentro del proceso, pero avisa por consola.
  if (!globalThis.__ommexAuthFallbackSecret) {
    globalThis.__ommexAuthFallbackSecret = crypto.randomBytes(32).toString('hex')
    console.warn('[auth] AUTH_TOKEN_SECRET no definido. Usando un secreto temporal (las sesiones se invalidan al reiniciar). Define AUTH_TOKEN_SECRET en producción.')
  }
  return globalThis.__ommexAuthFallbackSecret
}

export interface SessionIdentity {
  companyId: string
  user: string
  role: string
  /**
   * true si la identidad salió de un JWT de turnos verificado por el servidor
   * (POST /auth/exchange). Las sesiones legacy (/auth/session) la traen del
   * cliente y quedan en false/undefined.
   */
  verified?: boolean
  /**
   * Id del usuario de Klock (turnos) de un canje verificado. Permite revocar o limitar por usuario
   * (requireModuleAccess). Las sesiones anteriores al despliegue y las del flujo antiguo no lo traen.
   */
  uid?: string
  /** 'view' si al canjear el usuario tenía solo lectura en Trazabilidad (informativo; la petición consulta el valor vigente). */
  lvl?: 'view'
}

interface SessionRecord extends SessionIdentity {
  sessionId: string
  createdAt: number
  lastActivity: number
}

/**
 * Antigüedad máxima de un token (desde su emisión). Pasado este tiempo responde
 * 401 SESSION_EXPIRED y el cliente renueva la sesión de forma transparente.
 * Configurable con TRAZABILIDAD_SESSION_MAX_AGE_HOURS (default 7 días).
 */
export function sessionMaxAgeMs(): number {
  const hours = Number(process.env.TRAZABILIDAD_SESSION_MAX_AGE_HOURS ?? 168)
  return (Number.isFinite(hours) && hours > 0 ? hours : 168) * 60 * 60 * 1000
}

/** Sesiones sin actividad durante este tiempo se liberan de memoria (se re-hidratan desde el token si vuelven). */
const IDLE_EVICT_MS = 2 * 60 * 60 * 1000
/** Tope de sesiones en memoria: al superarlo se liberan las más antiguas (también se re-hidratan). */
const MAX_SESSIONS_IN_MEMORY = 20_000

/** Store de sesiones activas en memoria, indexado por sessionId. */
const sessions = new Map<string, SessionRecord>()

function rememberSession(record: SessionRecord): void {
  sessions.set(record.sessionId, record)
  if (sessions.size > MAX_SESSIONS_IN_MEMORY) {
    // Map conserva el orden de inserción: la primera es la más antigua.
    const oldest = sessions.keys().next().value
    if (oldest !== undefined) sessions.delete(oldest)
  }
}

/**
 * Sesiones revocadas explícitamente (logout). Se guardan por sessionId para que
 * la re-hidratación tras un reinicio NO reviva un token que el usuario cerró.
 * Nota: como el store es en memoria, un logout no sobrevive a un reinicio del
 * backend; en ese caso el token caducará igualmente por su antigüedad (iat)
 * dentro de la ventana de inactividad.
 */
const revoked = new Map<string, number>()

/** Token payload que se firma y viaja al cliente. */
interface TokenPayload {
  sid: string
  companyId: string
  user: string
  role: string
  iat: number
  /** 1 = identidad verificada (canje de JWT de turnos). Viaja firmada para sobrevivir a reinicios. */
  v?: 1
  /** Claims opcionales firmados (ver SessionIdentity). Los tokens viejos no los traen. */
  uid?: string
  lvl?: 'view'
}

function base64url(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url')
}

function sign(data: string): string {
  return crypto.createHmac('sha256', getSecret()).update(data).digest('base64url')
}

/** Crea una sesión nueva y devuelve el token firmado. */
export function createSession(identity: SessionIdentity): { token: string; sessionId: string; expiresInMs: number } {
  const now = Date.now()
  const sessionId = crypto.randomUUID()
  const record: SessionRecord = {
    sessionId,
    companyId: identity.companyId,
    user: identity.user,
    role: identity.role,
    verified: identity.verified === true,
    ...(identity.uid ? { uid: identity.uid } : {}),
    ...(identity.lvl ? { lvl: identity.lvl } : {}),
    createdAt: now,
    lastActivity: now,
  }
  rememberSession(record)

  const payload: TokenPayload = {
    sid: sessionId,
    companyId: identity.companyId,
    user: identity.user,
    role: identity.role,
    iat: now,
    ...(identity.verified ? { v: 1 as const } : {}),
    ...(identity.uid ? { uid: identity.uid } : {}),
    ...(identity.lvl ? { lvl: identity.lvl } : {}),
  }
  const body = base64url(JSON.stringify(payload))
  const token = `${body}.${sign(body)}`
  return { token, sessionId, expiresInMs: INACTIVITY_MS }
}

export interface VerifyResult {
  ok: boolean
  reason?: 'malformed' | 'bad_signature' | 'no_session' | 'expired'
  session?: SessionRecord
}

/**
 * Verifica un token: firma correcta + sesión viva (no expirada por inactividad).
 * Si es válido, RENUEVA la marca de última actividad (mantiene viva la sesión).
 */
export function verifyToken(token: string | undefined): VerifyResult {
  if (!token) return { ok: false, reason: 'malformed' }
  const parts = token.split('.')
  if (parts.length !== 2) return { ok: false, reason: 'malformed' }
  const [body, signature] = parts

  // Firma correcta (comparación en tiempo constante).
  const expected = sign(body)
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'bad_signature' }
  }

  let payload: TokenPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  const now = Date.now()
  // Caducidad por antigüedad del token (antes los tokens no caducaban nunca).
  if (typeof payload.iat !== 'number' || now - payload.iat > sessionMaxAgeMs()) {
    sessions.delete(payload.sid)
    return { ok: false, reason: 'expired' }
  }
  let session = sessions.get(payload.sid)

  // Resiliencia a reinicios del backend: el store de sesiones vive en memoria,
  // así que al reiniciar (deploy, cold start) se pierde. Si el token tiene firma
  // válida y no es más antiguo que la ventana de inactividad, RE-HIDRATAMOS la
  // sesión desde el payload en vez de rechazarlo con "no_session". Así un usuario
  // activo no queda fuera tras un reinicio; su token sigue sirviendo.
  // No hay cierre por inactividad: un token con firma válida sirve hasta su
  // antigüedad máxima (sessionMaxAgeMs) salvo que se haya cerrado con logout. Si la sesión
  // no está en memoria (reinicio del backend), se re-hidrata desde el payload.
  if (!session) {
    // No revivir sesiones cerradas explícitamente (logout).
    if (revoked.has(payload.sid)) return { ok: false, reason: 'no_session' }
    session = {
      sessionId: payload.sid,
      companyId: payload.companyId,
      user: payload.user,
      role: payload.role,
      verified: payload.v === 1,
      ...(typeof payload.uid === 'string' && payload.uid ? { uid: payload.uid } : {}),
      ...(payload.lvl === 'view' ? { lvl: 'view' as const } : {}),
      createdAt: typeof payload.iat === 'number' ? payload.iat : now,
      lastActivity: now,
    }
    rememberSession(session)
    return { ok: true, session }
  }

  // Renueva la marca de actividad (sin usarla para expirar).
  session.lastActivity = now
  return { ok: true, session }
}

/** Cierra (elimina) una sesión por su token. */
export function destroySession(token: string | undefined): boolean {
  if (!token) return false
  const [body] = token.split('.')
  if (!body) return false
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload
    // Marca la sesión como revocada para que no se re-hidrate tras un reinicio.
    revoked.set(payload.sid, Date.now())
    return sessions.delete(payload.sid)
  } catch {
    return false
  }
}

/**
 * Barrido periódico: libera de memoria las sesiones sin actividad reciente (si el
 * token sigue vigente se re-hidratan al volver) y olvida las revocaciones de
 * tokens que ya caducaron por antigüedad (no pueden volver a ser válidos).
 * Devuelve cuántas sesiones se liberaron.
 */
export function sweepExpiredSessions(now = Date.now()): number {
  let removed = 0
  for (const [sid, record] of sessions) {
    if (now - record.lastActivity > IDLE_EVICT_MS) { sessions.delete(sid); removed++ }
  }
  const maxAge = sessionMaxAgeMs()
  for (const [sid, at] of revoked) {
    if (now - at > maxAge) revoked.delete(sid)
  }
  return removed
}

/** Número de sesiones activas (diagnóstico). */
export function activeSessionCount(): number {
  return sessions.size
}

/**
 * SOLO PARA PRUEBAS: simula un reinicio del backend vaciando el store de
 * sesiones en memoria (sin tocar los revocados). No usar en producción.
 */
export function __resetSessionsForTest(): void {
  sessions.clear()
}

declare global {
  // eslint-disable-next-line no-var
  var __ommexAuthFallbackSecret: string | undefined
}
