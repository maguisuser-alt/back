/**
 * Acceso de un usuario de Klock a los productos externos (Tracer y Horarios).
 *
 * Una lectura puntual del usuario con caché de 15 s por proceso (ADR 0007).
 * - Falla ABIERTA: si la base no responde, no se exige nada (igual que requireAuth).
 * - Kill switch KLOCK_ACCESS_ENFORCEMENT=false: nunca se exige nada.
 * - Los permisos del cargo cuentan solo si `Position.accessExplicit === true` (ADR 0014).
 * - `invalidateKlockAccess(userId)` la usa PUT /users/:id/access; el otro
 *   servidor ve el cambio en ≤ 15 s por el TTL.
 */
import type { User } from '../types.js'
import { productAccess, type PositionAccessSlice, type ProductAccess } from './access-overrides.js'

export const KLOCK_ACCESS_TTL_MS = 15_000

type UserSlice = Pick<User, 'role' | 'accessOverrides'> & { positionAccess?: PositionAccessSlice }
export type KlockUserLoader = (userId: string) => Promise<UserSlice | null>

/** Lector por defecto: una consulta puntual con proyección (no carga la base). */
const defaultLoader: KlockUserLoader = async (userId) => {
  const { getUsersCollection } = await import('./mongodb.js')
  const user = (await (await getUsersCollection()).findOne(
    { id: userId } as never,
    { projection: { _id: 0, role: 1, accessOverrides: 1, positionId: 1, companyId: 1 } },
  )) as (UserSlice & { positionId?: string; companyId?: string }) | null
  if (!user) return null
  const { positionId, companyId, ...slice } = user
  // Solo se lee el cargo si el usuario no es admin; y solo cuenta si es explícito (ADR 0014).
  if (positionId && slice.role !== 'admin') {
    const { getPositionsCollection } = await import('./mongodb.js')
    const pos = (await (await getPositionsCollection()).findOne(
      { id: positionId, companyId } as never,
      { projection: { _id: 0, accessExplicit: 1, permissions: 1, permissionLevels: 1 } },
    )) as (PositionAccessSlice & { accessExplicit?: boolean }) | null
    if (pos?.accessExplicit === true) {
      slice.positionAccess = { permissions: pos.permissions ?? [], permissionLevels: pos.permissionLevels ?? {} }
    }
  }
  return slice
}

let loader: KlockUserLoader = defaultLoader
const cache = new Map<string, { user: UserSlice | null; at: number }>()
const MAX_CACHE = 5_000

/** Kill switch: solo `false` lo apaga (por defecto encendido). */
export function isKlockAccessEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KLOCK_ACCESS_ENFORCEMENT ?? 'true').trim().toLowerCase() !== 'false'
}

export async function getKlockProductAccess(userId: string, module: 'trazabilidad' | 'academia'): Promise<ProductAccess> {
  if (!isKlockAccessEnforced() || !userId) return { enforced: false }
  const now = Date.now()
  let hit = cache.get(userId)
  if (!hit || now - hit.at >= KLOCK_ACCESS_TTL_MS) {
    try {
      hit = { user: await loader(userId), at: now }
    } catch {
      return { enforced: false } // falla abierta
    }
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
    cache.set(userId, hit)
  }
  // Usuario inexistente: lo bloquean ya requireAuth / isUserActive; aquí no se exige nada.
  if (!hit.user) return { enforced: false }
  return productAccess(hit.user, module)
}

export function invalidateKlockAccess(userId: string): void {
  cache.delete(userId)
}

/** Al editar un cargo: vacía la caché de este proceso (el otro servidor la ve en ≤ 15 s por el TTL). */
export function invalidateAllKlockAccess(): void {
  cache.clear()
}

/** Solo pruebas. */
export function __setKlockUserLoaderForTests(next: KlockUserLoader | null): void {
  loader = next ?? defaultLoader
  cache.clear()
}
