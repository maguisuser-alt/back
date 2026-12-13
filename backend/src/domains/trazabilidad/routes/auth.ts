/**
 * Rutas de autenticación por token.
 *
 *  POST /api/auth/exchange  → canjea un JWT de turnos (Klock) por una sesión
 *                             "verificada": companyId y rol salen del token
 *                             verificado, nunca del body. (Paso 1 de QW3.)
 *  POST /api/auth/session   → LEGACY: emite un token para la identidad que
 *                             manda el cliente (sin credenciales). Solo activo
 *                             mientras TRAZABILIDAD_LEGACY_SESSION != 'false'.
 *  POST /api/auth/heartbeat → "late" que mantiene viva la sesión y el backend
 *                             mientras el usuario tenga la app abierta. Renueva
 *                             la marca de actividad. Requiere token.
 *  POST /api/auth/logout    → cierra la sesión (invalida el token). Requiere token.
 *
 * Estas rutas son PÚBLICAS salvo heartbeat/logout, que exigen token.
 */
import { Router } from 'express'
import { isLegacyTracerSessionEnabled } from '../../../core/config.js'
import { verifyToken as verifyTurnosToken } from '../../turnos/lib/auth.js'
import { isCompanyActive, isUserActive } from '../../turnos/lib/access-cache.js'
import { getUsersCollection } from '../../turnos/lib/mongodb.js'
import { createSession, destroySession, INACTIVITY_MS } from '../lib/auth.js'
import { requireToken } from '../middleware/requireToken.js'
import { getKlockProductAccess } from '../../turnos/lib/klock-access.js'

export const authRouter = Router()

/** Nombre visible del usuario (solo para mostrar/auditar; nunca para autorizar). */
async function displayNameOf(userId: string, fallback: string): Promise<string> {
  try {
    const user = (await (await getUsersCollection()).findOne(
      { id: userId } as never,
      { projection: { _id: 0, nombreCompleto: 1 } },
    )) as { nombreCompleto?: string } | null
    if (user?.nombreCompleto) return user.nombreCompleto
  } catch {
    // Sin BD se usa el nombre que envía el cliente (solo visual).
  }
  return fallback
}

/**
 * POST /api/auth/exchange
 * Body: { turnosToken, user?, companyId? }
 * Devuelve: { token, expiresInMs, inactivityMs, companyId, role, verified: true }
 *
 * Verifica el JWT de turnos (firma, vencimiento, aud) y abre una sesión de
 * trazabilidad con companyId/rol DEL TOKEN. `companyId` del body solo se usa
 * si el token es root (root puede actuar sobre cualquier empresa). `user` del
 * body es solo el nombre a mostrar si no se encuentra en la base.
 */
authRouter.post('/exchange', async (req, res) => {
  const { turnosToken, user, companyId: requestedCompanyId } = (req.body ?? {}) as Record<string, unknown>
  if (typeof turnosToken !== 'string' || !turnosToken.trim()) {
    res.status(400).json({ message: 'turnosToken es requerido.', code: 'TOKEN_REQUIRED' })
    return
  }
  let claims: { userId: string; companyId: string; role: string }
  try {
    claims = verifyTurnosToken(turnosToken.trim())
  } catch {
    res.status(401).json({ message: 'Token de sesión inválido o vencido.', code: 'TOKEN_INVALID' })
    return
  }

  const fallbackName = String(user ?? '').trim()
  if (claims.role === 'root') {
    const companyId = String(requestedCompanyId ?? '').trim() || 'root'
    const { token, expiresInMs } = createSession({ companyId, user: fallbackName || 'root', role: 'root', verified: true })
    res.json({ token, expiresInMs, inactivityMs: INACTIVITY_MS, companyId, role: 'root', verified: true, accessLevel: 'edit' })
    return
  }

  if (!claims.companyId) {
    res.status(401).json({ message: 'El token no tiene empresa.', code: 'TOKEN_INVALID' })
    return
  }
  try {
    if (!(await isCompanyActive(claims.companyId))) {
      res.status(403).json({ code: 'COMPANY_INACTIVE', message: 'Tu empresa está inactiva. Contacta al administrador del sistema.' })
      return
    }
    if (!(await isUserActive(claims.userId, claims.companyId))) {
      res.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario fue desactivado. Contacta al administrador de tu empresa.' })
      return
    }
  } catch {
    // Igual que turnos/requireAuth: si falla la lectura de la base no se corta la operación.
  }

  // Permisos por usuario (ADR 0007): solo se exige lo que el admin puso explícito para Trazabilidad.
  // Falla abierta si la base no responde; KLOCK_ACCESS_ENFORCEMENT=false lo apaga.
  const access = await getKlockProductAccess(claims.userId, 'trazabilidad')
  if (access.enforced && !access.allowed) {
    res.status(403).json({ code: 'MODULE_DENIED', message: 'No tienes acceso a Trazabilidad. Pide acceso al administrador de tu empresa.' })
    return
  }
  const accessLevel = access.enforced ? access.level : 'edit'

  const name = await displayNameOf(claims.userId, fallbackName)
  const { token, expiresInMs } = createSession({
    companyId: claims.companyId, user: name, role: claims.role, verified: true,
    uid: claims.userId, ...(accessLevel === 'view' ? { lvl: 'view' as const } : {}),
  })
  res.json({ token, expiresInMs, inactivityMs: INACTIVITY_MS, companyId: claims.companyId, role: claims.role, verified: true, accessLevel })
})

/**
 * POST /api/auth/session  (LEGACY, se cierra en el paso 2)
 * Body: { companyId, user?, role? }
 * Devuelve: { token, expiresInMs, inactivityMs }
 *
 * La identidad proviene del portal que embebe la app. Se exige al menos
 * companyId para emitir el token.
 */
authRouter.post('/session', (req, res) => {
  if (!isLegacyTracerSessionEnabled()) {
    res.status(410).json({ message: 'Inicio de sesión antiguo deshabilitado. Abre Trazabilidad desde Klock.', code: 'LEGACY_SESSION_DISABLED' })
    return
  }
  const { companyId, user, role } = req.body ?? {}
  if (!companyId || !String(companyId).trim()) {
    res.status(400).json({ message: 'companyId es requerido para iniciar sesión.', code: 'COMPANY_REQUIRED' })
    return
  }
  // Se registra para medir cuándo se puede apagar (TRAZABILIDAD_LEGACY_SESSION=false).
  console.warn('[trazabilidad] sesión legacy sin turnosToken para companyId=%s', String(companyId).trim())
  const { token, expiresInMs } = createSession({
    companyId: String(companyId).trim(),
    user: String(user ?? '').trim(),
    role: String(role ?? '').trim(),
  })
  res.json({ token, expiresInMs, inactivityMs: INACTIVITY_MS })
})

/**
 * POST /api/auth/heartbeat
 * Mantiene viva la sesión (y el backend despierto) mientras el usuario está
 * activo. requireToken ya renueva la marca de actividad al verificar el token.
 */
authRouter.post('/heartbeat', requireToken, (req, res) => {
  res.json({ ok: true, inactivityMs: INACTIVITY_MS, user: req.session?.user ?? '' })
})

/**
 * POST /api/auth/logout
 * Cierra la sesión actual (invalida el token).
 */
authRouter.post('/logout', requireToken, (req, res) => {
  const header = req.headers.authorization
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : undefined
  destroySession(token)
  res.json({ ok: true })
})
