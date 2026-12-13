import type { NextFunction, Request, Response } from 'express'
import { verifyToken } from '../lib/auth.js'
import { isInstitutionActive } from '../lib/company-active-cache.js'
import { HORARIOS_DENIED, HORARIOS_READ_ONLY, horariosAccessFor, resolveExternalUserId } from '../lib/klock-link-access.js'
import type { UserRole } from '../types.js'

// La declaración global `Express.Request.authUser` vive en un único lugar
// (domains/turnos/middleware/auth.ts) para evitar colisiones de tipos (TS2717).
// El rol de turnos es un superconjunto del de academia, por lo que el
// `authUser` de academia es asignable a esa declaración sin cambios.

export function requireAuth(request: Request, response: Response, next: NextFunction) {
  const authorization = request.headers.authorization

  if (!authorization?.startsWith('Bearer ')) {
    response.status(401).json({ message: 'Token requerido.' })
    return
  }

  const token = authorization.replace('Bearer ', '')

  try {
    request.authUser = verifyToken(token)
    // Root no pertenece a una institución; no se valida empresa activa.
    if (request.authUser.role === 'root') {
      next()
      return
    }
    void checkCompanyActive(request, response, next)
  } catch {
    response.status(401).json({ message: 'Token inválido o vencido.' })
  }
}

/** Middleware que exige rol root. */
export function requireRoot(request: Request, response: Response, next: NextFunction) {
  if (!request.authUser || request.authUser.role !== 'root') {
    response.status(403).json({ message: 'Acceso denegado. Se requiere rol root.' })
    return
  }
  next()
}

async function checkCompanyActive(request: Request, response: Response, next: NextFunction) {
  try {
    if (!(await isInstitutionActive(request.authUser!.companyId))) {
      response.status(403).json({ message: 'Tu institución está inactiva. Contacta al administrador.' })
      return
    }
  } catch {
    // Si falla la lectura, dejar pasar
  }
  await checkUserAccess(request, response, next)
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Permisos por usuario de Klock (ADR 0007). Solo aplica a usuarios vinculados (externalUserId) y a
 * rutas que pasan por requireAuth (no /api/auth ni /api/root). Falla abierta.
 */
async function checkUserAccess(request: Request, response: Response, next: NextFunction) {
  try {
    const externalUserId = await resolveExternalUserId(request.authUser!.userId)
    const access = await horariosAccessFor(externalUserId)
    if (access.denied) {
      response.status(403).json(HORARIOS_DENIED)
      return
    }
    if (access.level === 'view' && !SAFE_METHODS.has(request.method.toUpperCase())) {
      response.status(403).json(HORARIOS_READ_ONLY)
      return
    }
  } catch {
    // Falla abierta
  }
  next()
}

/** Middleware de roles. */
export function requireRole(roles: UserRole[]) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (!request.authUser) {
      response.status(401).json({ message: 'Sesión no válida.' })
      return
    }
    if (roles.includes(request.authUser.role as UserRole)) {
      next()
      return
    }
    response.status(403).json({ message: 'No tienes permisos para esta acción.' })
  }
}
