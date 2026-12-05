/**
 * Límite de intentos para endpoints de login (fuerza bruta).
 *
 * Solo cuentan los intentos FALLIDOS (status >= 400): un usuario que entra bien
 * no consume cupo, así que una oficina que comparte IP no se bloquea por uso normal.
 * Requiere `app.set('trust proxy', ...)` para que req.ip sea la IP real.
 */
import { rateLimit } from 'express-rate-limit'

export function loginRateLimit() {
  return rateLimit({
    windowMs: 15 * 60_000,
    limit: Number(process.env.LOGIN_RATE_LIMIT ?? 20),
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { message: 'Demasiados intentos de inicio de sesión. Espera unos minutos e inténtalo de nuevo.', code: 'TOO_MANY_ATTEMPTS' },
  })
}
