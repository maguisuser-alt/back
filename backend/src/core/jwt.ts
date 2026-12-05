/**
 * JWT de turnos y academia con `aud` por dominio.
 *
 * Transición (paso 1): se emiten con `aud` y se aceptan tokens SIN `aud`
 * (emitidos antes del despliegue, duran como máximo 8 h). Un token con `aud`
 * de otro dominio se rechaza. Paso 2 (ver docs/PASO-2-seguridad.md): exigir `aud`.
 */
import jwt from 'jsonwebtoken'
import { getJwtSecret } from './config.js'

export type JwtAudience = 'turnos' | 'academia'

const JWT_EXPIRES_IN = '8h'

export function signJwt(payload: object, audience: JwtAudience): string {
  return jwt.sign(payload, getJwtSecret(), { expiresIn: JWT_EXPIRES_IN, audience })
}

/** Verifica firma y vencimiento; acepta `aud` ausente o incluido en `accepted`. Lanza si no es válido. */
export function verifyJwt<T>(token: string, accepted: readonly JwtAudience[]): T & { aud?: string | string[] } {
  const payload = jwt.verify(token, getJwtSecret()) as T & { aud?: string | string[] }
  const aud = payload.aud
  if (aud !== undefined) {
    const list = Array.isArray(aud) ? aud : [aud]
    if (!list.some((a) => (accepted as readonly string[]).includes(a))) {
      throw new jwt.JsonWebTokenError(`audiencia no válida: ${list.join(',')}`)
    }
  }
  return payload
}
