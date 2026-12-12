/**
 * Token del enlace público de una solicitud de turno (ADR 0005).
 *
 * token = base64url(HMAC-SHA256(K, 'treq:v1:' + requestId + ':' + attempt)), 43 caracteres.
 * En Mongo solo se guarda sha256(token): el despacho en segundo plano vuelve a
 * derivar el token desde (requestId, attempt) para armar el enlace.
 * NUNCA se registra un token en los logs.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { getTurnRequestLinkKey } from '../../../core/config.js'

export const TOKEN_REGEX = /^[A-Za-z0-9_-]{43}$/
export const REQUEST_ID_REGEX = /^treq_[A-Za-z0-9]{12}$/

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** 'treq_' + 12 caracteres base62 (identificador, no es secreto). */
export function generateRequestId(): string {
  const bytes = randomBytes(12)
  let out = 'treq_'
  // 248 = 62 * 4: se descartan los bytes >= 248 para no sesgar la distribución
  for (const b of bytes) out += BASE62[(b >= 248 ? b - 248 : b) % 62]
  return out
}

export function deriveRequestToken(requestId: string, attempt: number, key: Buffer = getTurnRequestLinkKey()): string {
  return createHmac('sha256', key).update(`treq:v1:${requestId}:${attempt}`).digest('base64url')
}

export function hashRequestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function isValidTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_REGEX.test(token)
}

/** Enlace público para el trabajador; null si APP_PUBLIC_URL no está definida. */
export function buildPublicUrl(token: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = (env.APP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) return null
  return `${base}/turno/${token}`
}
