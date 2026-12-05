/**
 * Tenant desde la sesión (paso 1 de QW4).
 *
 * Si la sesión es "verificada" (canjeada desde un JWT de turnos en
 * POST /auth/exchange), la empresa la decide el servidor: un companyId distinto
 * en el body o en la query se rechaza con 403 TENANT_MISMATCH. Root puede
 * seguir eligiendo empresa. Las sesiones legacy (/auth/session) no cambian.
 */
import type { NextFunction, Request, Response } from 'express'

function differs(value: unknown, companyId: string): boolean {
  if (value === undefined || value === null || value === '') return false
  return String(value).trim() !== companyId
}

export function enforceSessionTenant(req: Request, res: Response, next: NextFunction): void {
  const s = req.session
  if (!s?.verified || s.role === 'root') { next(); return }
  const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : undefined
  const query = req.query as Record<string, unknown> | undefined
  if (differs(body?.companyId, s.companyId) || differs(query?.companyId, s.companyId)) {
    res.status(403).json({ message: 'No puedes acceder a datos de otra empresa.', code: 'TENANT_MISMATCH' })
    return
  }
  next()
}
