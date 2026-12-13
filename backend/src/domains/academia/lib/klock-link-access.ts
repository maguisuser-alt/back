/**
 * Permisos por usuario de Klock aplicados a Horarios (ADR 0007).
 *
 * Los usuarios de Horarios vinculados a turnos traen `externalUserId` (id del usuario de Klock). Aquí se
 * resuelve ese vínculo con caché de 15 s y se consulta el acceso al módulo 'academia'. Falla abierta:
 * ante cualquier error o usuario sin vínculo no se exige nada.
 */
import { getKlockProductAccess } from '../../turnos/lib/klock-access.js'
import { getUsersCollection } from './mongodb.js'

const TTL_MS = 15_000
const cache = new Map<string, { externalUserId: string | null; at: number }>()

export type ExternalIdLoader = (userId: string) => Promise<string | null>

const defaultLoader: ExternalIdLoader = async (userId) => {
  const doc = (await (await getUsersCollection()).findOne(
    { id: userId } as never,
    { projection: { _id: 0, externalUserId: 1 } },
  )) as { externalUserId?: string | null } | null
  return doc?.externalUserId || null
}
let loader: ExternalIdLoader = defaultLoader

export function __setExternalIdLoaderForTests(next: ExternalIdLoader | null): void {
  loader = next ?? defaultLoader
  cache.clear()
}

export async function resolveExternalUserId(userId: string): Promise<string | null> {
  const hit = cache.get(userId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.externalUserId
  const externalUserId = await loader(userId)
  cache.set(userId, { externalUserId, at: Date.now() })
  return externalUserId
}

export type HorariosAccess = { denied: false; level: 'view' | 'edit' | 'full' } | { denied: true }

/** Acceso a Horarios del usuario de Klock `externalUserId`. Sin vínculo o con fallo: libre (edit). */
export async function horariosAccessFor(externalUserId: string | null | undefined): Promise<HorariosAccess> {
  if (!externalUserId) return { denied: false, level: 'edit' }
  try {
    const a = await getKlockProductAccess(externalUserId, 'academia')
    if (!a.enforced) return { denied: false, level: 'edit' }
    if (!a.allowed) return { denied: true }
    return { denied: false, level: a.level }
  } catch {
    return { denied: false, level: 'edit' }
  }
}

export const HORARIOS_DENIED = { code: 'MODULE_DENIED', message: 'No tienes acceso a Horarios. Pide acceso al administrador de tu empresa.' }
export const HORARIOS_READ_ONLY = { code: 'READ_ONLY', message: 'Tienes acceso de solo lectura en Horarios.' }
