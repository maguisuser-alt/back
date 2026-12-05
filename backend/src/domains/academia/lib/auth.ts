import bcrypt from 'bcryptjs'
import { getJwtSecret } from '../../../core/config.js'
import { signJwt, verifyJwt } from '../../../core/jwt.js'
import type { AuthUser } from '../types.js'

// Falla al cargar (arranque) si falta JWT_SECRET en producción.
getJwtSecret()

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10)
}

export async function comparePassword(password: string, passwordHash: string) {
  return bcrypt.compare(password, passwordHash)
}

/** Firma un JWT de academia (aud='academia', 8 h). */
export function signToken(payload: AuthUser) {
  return signJwt(payload, 'academia')
}

/** Acepta tokens con aud='academia' o sin aud (emitidos antes de la transición). */
export function verifyToken(token: string) {
  return verifyJwt<AuthUser>(token, ['academia'])
}
