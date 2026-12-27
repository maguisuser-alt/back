/**
 * Permiso "Acceso a Klock" del cargo.
 *
 * Un cargo con `klockAccess === false` no entra a Klock (web ni app): esas
 * personas usan Horarios por fuera de Klock, con su documento y PIN. Los
 * administradores siempre entran (si no, nadie podría volver a habilitarlo).
 * Cargo sin el campo = acceso (comportamiento histórico).
 */
import type { Position, User } from '../types.js'

export const KLOCK_DENIED = {
  code: 'KLOCK_DENIED',
  message: 'Tu cargo no tiene acceso a Klock. Ingresa a Horarios con tu documento y PIN, o pide acceso al administrador de tu empresa.',
} as const

export function klockEntryDenied(user: Pick<User, 'role' | 'positionId'>, position: Pick<Position, 'id' | 'klockAccess'> | null | undefined): boolean {
  if (user.role === 'admin') return false
  if (!user.positionId || !position || position.id !== user.positionId) return false
  return position.klockAccess === false
}
