/**
 * Acceso a /turnos/api/whatsapp-turnos/* (antes sin autenticación, QA-06).
 *
 * - Llamada interna de trazabilidad (modo unificado): cabecera X-Ommex-Internal
 *   con la clave derivada de JWT_SECRET → pasa como antes.
 * - Resto: JWT de turnos válido (requireAuth). Si no es root, el companyId del
 *   body/query debe ser el de su token (403 TENANT_MISMATCH si es otro).
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { getInternalServiceKey } from '../../../core/config.js'
import { requireAuth } from './auth.js'

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

export const INTERNAL_HEADER = 'x-ommex-internal'

export function isInternalCall(req: Request): boolean {
  const presented = req.headers[INTERNAL_HEADER]
  return typeof presented === 'string' && presented.length > 0 && safeEqual(presented, getInternalServiceKey())
}

function sameCompany(req: Request, res: Response, next: NextFunction): void {
  const user = req.authUser
  if (!user || user.role === 'root') { next(); return }
  const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {}
  const query = req.query as Record<string, unknown>
  for (const value of [body.companyId, query.companyId]) {
    if (value !== undefined && value !== null && value !== '' && String(value) !== user.companyId) {
      res.status(403).json({ message: 'No puedes operar el WhatsApp de otra empresa.', code: 'TENANT_MISMATCH' })
      return
    }
  }
  next()
}

export function requireWhatsAppTurnosAccess(req: Request, res: Response, next: NextFunction): void {
  if (isInternalCall(req)) { next(); return }
  requireAuth(req, res, () => sameCompany(req, res, next))
}
