import type { EmailErrorCode, EmailErrorKind } from './types.js'

export const BASE_DELAYS_MS = [1000, 4000, 10000, 20000]
/** Si el proveedor pide esperar más que esto, no se reintenta en el proceso. */
export const MAX_RETRY_AFTER_MS = 10_000

/** Espera antes del reintento tras el intento `attempt` (1-based), con jitter ±20 %. */
export function computeDelay(attempt: number, retryAfterMs: number | undefined, random: () => number): number {
  const base = BASE_DELAYS_MS[Math.min(Math.max(attempt, 1), BASE_DELAYS_MS.length) - 1]
  let delay = Math.round(base * (0.8 + 0.4 * random()))
  if (retryAfterMs && retryAfterMs > 0) delay = Math.max(delay, retryAfterMs)
  return delay
}

/** ¿Vale la pena repetir en el mismo proceso? */
export function isRetryable(
  err: { code: EmailErrorCode; kind: EmailErrorKind; retryAfterMs?: number },
  adapterHasIdempotency: boolean,
): boolean {
  if (err.kind !== 'retryable') return false
  if (err.code === 'QUOTA_EXCEEDED' || err.code === 'UNKNOWN') return false
  // Timeout ambiguo: pudo enviarse; sin idempotencia reintentar duplicaría.
  if (err.code === 'TIMEOUT' && !adapterHasIdempotency) return false
  if (err.retryAfterMs !== undefined && err.retryAfterMs > MAX_RETRY_AFTER_MS) return false
  return true
}
