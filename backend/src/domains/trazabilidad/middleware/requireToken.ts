/**
 * Middleware de autenticación por token (Bearer).
 *
 * Protege las rutas de datos. Lee el token de `Authorization: Bearer <token>`,
 * lo verifica y, si la sesión sigue viva, inyecta la identidad en `req.session`
 * y continúa. Si no, responde 401 con un código para que el cliente reaccione
 * (p. ej. volver a crear sesión o cerrar sesión por inactividad).
 */
import type { NextFunction, Request, Response } from 'express'
import { verifyToken, type SessionIdentity } from '../lib/auth.js'
import { verifyJwt } from '../../../core/jwt.js'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      session?: SessionIdentity & { sessionId: string }
    }
  }
}

/**
 * Peticiones autenticadas con un JWT root REAL (turnos/academia, verificado con
 * JWT_SECRET). Es la única forma válida de ser root aquí: antes bastaba con que
 * el token de trazabilidad dijera `sid: 'root-session'`, y ese token lo puede
 * fabricar quien conozca AUTH_TOKEN_SECRET. La marca vive en memoria del
 * servidor (no en el token), así que el cliente no la puede falsificar.
 */
const jwtRootRequests = new WeakSet<object>()

/** true si la petición se autenticó con un JWT root de turnos o academia. */
export function isJwtRoot(req: Request): boolean {
  return jwtRootRequests.has(req)
}

/** sessionId reservado de la sesión sintética de root (nunca válido dentro de un token de trazabilidad). */
const ROOT_SESSION_ID = 'root-session'

function extractToken(req: Request): string | undefined {
  const header = req.headers.authorization
  if (header && header.startsWith('Bearer ')) return header.slice('Bearer '.length).trim()
  // Fallback: token por query (útil para EventSource/descargas que no envían headers).
  const q = req.query?.token
  if (typeof q === 'string' && q) return q
  return undefined
}

export function requireToken(req: Request, res: Response, next: NextFunction): void {
  const token = extractToken(req)
  
  // 1. Intenta verificar como token de Trazabilidad (sesión activa).
  const result = verifyToken(token)

  if (result.ok) {
    const s = result.session!
    // Ningún token legítimo de trazabilidad usa el id reservado de root: si lo
    // trae, fue fabricado. Se rechaza.
    if (s.sessionId === ROOT_SESSION_ID) {
      res.status(401).json({ message: 'No autorizado. Token inválido o ausente.', code: 'TOKEN_INVALID' })
      return
    }
    req.session = {
      sessionId: s.sessionId, companyId: s.companyId, user: s.user, role: s.role, verified: s.verified === true,
      ...(s.uid ? { uid: s.uid } : {}), ...(s.lvl ? { lvl: s.lvl } : {}),
    }
    next()
    return
  }

  // 2. Si falló, intenta verificar como JWT root de turnos o academia (Root Panel).
  // Esto permite que el portal host sincronice configuraciones sin tener
  // una sesión previa en el microfrontend (Req 5.8). Solo se aceptan JWT con
  // aud 'turnos' o 'academia' (o sin aud, emitidos antes de la transición) y
  // rol root; root puede actuar sobre cualquier companyId.
  if (token) {
    try {
      const academiaUser = verifyJwt<{ userId?: string; role?: string }>(token, ['turnos', 'academia'])
      if (academiaUser && academiaUser.role === 'root') {
        // Inyectamos una sesión sintética de root para trazabilidad.
        req.session = {
          sessionId: ROOT_SESSION_ID,
          companyId: req.body?.companyId || (req.query?.companyId as string) || 'root',
          user: academiaUser.userId || 'root',
          role: 'root'
        }
        jwtRootRequests.add(req)
        next()
        return
      }
    } catch {
      // Si tampoco es de academia, seguimos con el error original.
    }
  }

  const status = 401
  const codeByReason: Record<string, string> = {
    malformed: 'TOKEN_MISSING',
    bad_signature: 'TOKEN_INVALID',
    no_session: 'SESSION_NOT_FOUND',
    expired: 'SESSION_EXPIRED',
  }
  const code = codeByReason[result.reason ?? 'malformed'] ?? 'UNAUTHORIZED'
  const message = result.reason === 'expired'
    ? 'Sesión cerrada por inactividad. Vuelve a iniciar sesión.'
    : 'No autorizado. Token inválido o ausente.'
  res.status(status).json({ message, code })
}
