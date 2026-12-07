import { EmailProviderError, sanitizeDetail } from '../errors.js'
import type { EmailAddress } from '../types.js'

export type FetchLike = typeof fetch

/** Segundos o fecha HTTP de Retry-After → ms. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined
  const secs = Number(value)
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000)
  const t = Date.parse(value)
  if (Number.isFinite(t)) return Math.max(0, t - now)
  return undefined
}

/**
 * Hace la petición. AbortError → TIMEOUT; TypeError/otros de red → NETWORK.
 * Nunca incluye la clave en el detalle.
 */
export async function doFetch(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  secrets: Array<string | undefined>,
): Promise<Response> {
  try {
    return await fetchFn(url, { ...init, signal })
  } catch (err) {
    const e = err as { name?: string; message?: string }
    if (signal.aborted || e?.name === 'AbortError' || e?.name === 'TimeoutError') {
      throw new EmailProviderError('TIMEOUT', 'retryable', 'la petición venció o fue cancelada')
    }
    throw new EmailProviderError('NETWORK', 'retryable', sanitizeDetail(e?.message ?? 'error de red', secrets))
  }
}

export async function readBody(res: Response, secrets: Array<string | undefined>): Promise<{ text: string; json: any }> {
  let text = ''
  try { text = await res.text() } catch { /* cuerpo ilegible */ }
  let json: any = null
  try { json = text ? JSON.parse(text) : null } catch { /* no es JSON */ }
  return { text: sanitizeDetail(text, secrets, 4000), json }
}

/** Clasificación genérica por status HTTP para lo que el adaptador no resolvió. */
export function genericStatusError(status: number, detailText: string, secrets: Array<string | undefined>, retryAfterMs?: number): EmailProviderError {
  const detail = sanitizeDetail(`${status} ${detailText}`, secrets)
  if (status === 401 || status === 403) return new EmailProviderError('PROVIDER_AUTH', 'config', detail, status)
  if (status === 429) return new EmailProviderError('RATE_LIMITED', 'retryable', detail, status, retryAfterMs)
  if (status >= 500 || status === 408) return new EmailProviderError('PROVIDER_UNAVAILABLE', 'retryable', detail, status, retryAfterMs)
  return new EmailProviderError('PROVIDER_REJECTED', 'permanent', detail, status)
}

export const toBase64 = (b: Buffer) => b.toString('base64')

export function nameOrUndefined(a: EmailAddress): { email: string; name?: string } {
  return a.name ? { email: a.email, name: a.name } : { email: a.email }
}
