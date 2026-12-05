/**
 * Bloqueo de operadores de MongoDB en el cuerpo (QA-12, inyección NoSQL).
 *
 * Muchas rutas pasan valores del body directo a filtros (`findOne({ companyId })`).
 * Si un valor de primer nivel es un objeto con claves `$...` (p. ej.
 * `{"companyId":{"$ne":null}}`) se responde 400. Los datos normales (objetos
 * anidados sin claves `$`) no se tocan. Además, campos de identidad usados en
 * filtros deben ser texto o número.
 */
import type { NextFunction, Request, Response } from 'express'

const ID_FIELDS = ['companyId', 'userId', 'trackingCode', 'folderId', 'turnId', 'operationId', 'id']

function hasOperatorKeys(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.keys(value as Record<string, unknown>).some((k) => k.startsWith('$'))
}

export function findInjection(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key.startsWith('$') || hasOperatorKeys(value)) return key
    if (ID_FIELDS.includes(key) && value !== null && value !== undefined && typeof value === 'object') return key
  }
  return null
}

export function rejectMongoOperators(req: Request, res: Response, next: NextFunction): void {
  const field = findInjection(req.body)
  if (field) {
    res.status(400).json({ message: `Valor inválido en "${field}".`, code: 'INVALID_INPUT' })
    return
  }
  next()
}
