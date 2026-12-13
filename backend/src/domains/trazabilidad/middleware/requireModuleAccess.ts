/**
 * Permisos por usuario en las rutas de Trazabilidad (ADR 0007). Va DESPUÉS de requireToken y
 * enforceSessionTenant.
 *
 * Solo actúa en sesiones verificadas con `uid` (canje de un JWT de turnos posterior al despliegue):
 *  - denegado por el admin     → 403 MODULE_DENIED
 *  - nivel 'view' y no GET/HEAD/OPTIONS → 403 READ_ONLY
 * Pasan sin comprobar: root, sesiones sin `uid` (tokens anteriores y flujo antiguo /auth/session; límites
 * R1 y R2 del plan) y cualquier fallo de lectura de la base (falla abierta). Con
 * KLOCK_ACCESS_ENFORCEMENT=false no se exige nada. Se consulta el valor VIGENTE (caché de 15 s), así un
 * cambio del admin aplica sin esperar a que caduque el token (hasta 7 días).
 */
import type { NextFunction, Request, Response } from 'express'
import { getKlockProductAccess } from '../../turnos/lib/klock-access.js'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function requireModuleAccess(module: 'trazabilidad') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const s = req.session
      if (!s || !s.verified || !s.uid || s.role === 'root') { next(); return }
      const access = await getKlockProductAccess(s.uid, module)
      if (!access.enforced) { next(); return }
      if (!access.allowed) {
        res.status(403).json({ code: 'MODULE_DENIED', message: 'No tienes acceso a Trazabilidad. Pide acceso al administrador de tu empresa.' })
        return
      }
      if (access.level === 'view' && !SAFE_METHODS.has(req.method.toUpperCase())) {
        res.status(403).json({ code: 'READ_ONLY', message: 'Tienes acceso de solo lectura en Trazabilidad.' })
        return
      }
      next()
    } catch {
      next() // falla abierta
    }
  }
}
