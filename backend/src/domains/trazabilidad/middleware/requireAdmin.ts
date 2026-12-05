/**
 * Protección de /trazabilidad/api/admin/*.
 *
 * Acepta:
 *  - un JWT root (turnos o academia) → sesión sintética 'root-session' de requireToken, o
 *  - la cabecera `X-Admin-Token` (o `Authorization: Bearer <ADMIN_TOKEN>`) igual a
 *    ADMIN_TOKEN, para crons/scripts externos. Comparación en tiempo constante.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { getAdminToken } from '../../../core/config.js'
import { isJwtRoot, requireToken } from './requireToken.js'

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

function presentedAdminToken(req: Request): string | undefined {
  const header = req.headers['x-admin-token']
  if (typeof header === 'string' && header.trim()) return header.trim()
  const auth = req.headers.authorization
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim()
  return undefined
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const adminToken = getAdminToken()
  const presented = presentedAdminToken(req)
  if (adminToken && presented && safeEqual(presented, adminToken)) { next(); return }

  const deny = () => { res.status(403).json({ message: 'Acceso denegado. Se requiere root o ADMIN_TOKEN.', code: 'ADMIN_REQUIRED' }) }
  // Reutiliza requireToken (que responde 401 si el token no es válido) y exige
  // un JWT root REAL: la marca la pone requireToken en el servidor, no el token.
  requireToken(req, res, () => {
    if (isJwtRoot(req)) { next(); return }
    deny()
  })
}
