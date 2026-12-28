/**
 * Verificación con rostro o huella al iniciar sesión en Klock.
 *
 * Con el ajuste de empresa `requireLoginVerification` activo, el documento ya
 * no basta: `/auth/login` responde `verificationRequired` con un token de paso
 * (10 min, audiencia propia: NO sirve como sesión) y la sesión solo se abre
 * cuando la persona demuestra que es ella con:
 *   - su huella / Face ID (WebAuthn, credencial ya registrada), o
 *   - su rostro (descriptor comparado en el servidor con los registrados).
 * Quien aún no tiene ninguno lo registra en ese mismo paso (primer ingreso).
 * Los administradores no se exigen, para que nadie deje la empresa sin acceso.
 */
import jwt from 'jsonwebtoken'
import { getJwtSecret } from '../../../core/config.js'
import type { Company, User } from '../types.js'

const AUD = 'turnos-login-verify'
const TTL_SECONDS = 10 * 60
/** Distancia euclidiana máxima entre descriptores de face-api.js para aceptar el rostro. */
export const FACE_MATCH_THRESHOLD = 0.5
export const MAX_FACE_FAILS = 5
export const FACE_LOCK_MS = 10 * 60_000

export type PendingLogin = { userId: string; companyId: string }

export function signPendingLogin(p: PendingLogin): string {
  return jwt.sign({ userId: p.userId, companyId: p.companyId }, getJwtSecret(), { expiresIn: TTL_SECONDS, audience: AUD })
}

/** null si el token no es válido, venció o no es de este paso. */
export function readPendingLogin(token: unknown): PendingLogin | null {
  if (typeof token !== 'string' || !token) return null
  try {
    const p = jwt.verify(token, getJwtSecret(), { audience: AUD }) as PendingLogin
    return p.userId ? { userId: p.userId, companyId: p.companyId } : null
  } catch { return null }
}

export function loginVerificationRequired(user: Pick<User, 'role'>, company: Pick<Company, 'settings'> | null | undefined): boolean {
  if (user.role === 'admin') return false
  return (company?.settings as { requireLoginVerification?: boolean } | undefined)?.requireLoginVerification === true
}

/** Descriptores de rostro registrados (perfil mejorado + el legado). */
export function storedFaceDescriptors(user: Pick<User, 'faceDescriptor' | 'faceProfile'>): number[][] {
  const out = (user.faceProfile?.faceDescriptors ?? []).map((d) => d.descriptor).filter((d) => Array.isArray(d) && d.length === 128)
  if (user.faceDescriptor?.length === 128) out.push(user.faceDescriptor)
  return out
}

export function loginMethods(user: Pick<User, 'faceDescriptor' | 'faceProfile' | 'biometric'>) {
  return {
    face: storedFaceDescriptors(user).length > 0,
    biometric: Boolean(user.biometric?.credentials?.length),
  }
}

export function isFaceDescriptor(v: unknown): v is number[] {
  return Array.isArray(v) && v.length === 128 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
}

export function faceDistance(a: number[], b: number[]): number {
  let s = 0
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d }
  return Math.sqrt(s)
}

/** Mejor coincidencia contra los rostros registrados. */
export function matchFace(stored: number[][], candidate: number[], threshold = FACE_MATCH_THRESHOLD) {
  let best = Infinity
  for (const s of stored) best = Math.min(best, faceDistance(s, candidate))
  return { matched: best <= threshold, distance: Number.isFinite(best) ? Number(best.toFixed(4)) : null }
}

// Intentos fallidos de rostro por usuario (en memoria; se reinician al reiniciar el servidor).
const fails = new Map<string, { count: number; until: number }>()

export function faceLocked(userId: string, now = Date.now()): number {
  const f = fails.get(userId)
  return f && f.until > now ? f.until - now : 0
}
export function recordFaceFail(userId: string, now = Date.now()): void {
  const f = fails.get(userId)
  const count = (f && f.until <= now && f.count >= MAX_FACE_FAILS ? 0 : f?.count ?? 0) + 1
  fails.set(userId, { count, until: count >= MAX_FACE_FAILS ? now + FACE_LOCK_MS : 0 })
}
export function clearFaceFails(userId: string): void { fails.delete(userId) }
