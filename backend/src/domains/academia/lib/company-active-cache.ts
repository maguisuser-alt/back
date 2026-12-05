/**
 * Caché corta (10 s) de "institución activa" para el middleware de auth.
 *
 * Antes el middleware llamaba a readDatabase() (TODAS las colecciones de TODAS
 * las instituciones) en cada request autenticado solo para leer `activa`.
 * Ahora es un findOne con proyección y caché; se invalida al cambiar el estado.
 */
import { getCompaniesCollection } from './mongodb.js'

const TTL_MS = 10_000
const cache = new Map<string, { activa: boolean; at: number }>()

/** false solo si la institución existe y está marcada como inactiva. */
export async function isInstitutionActive(companyId: string): Promise<boolean> {
  const hit = cache.get(companyId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.activa
  const company = (await (await getCompaniesCollection()).findOne(
    { id: companyId } as never,
    { projection: { _id: 0, activa: 1 } },
  )) as { activa?: boolean } | null
  const activa = company?.activa !== false
  cache.set(companyId, { activa, at: Date.now() })
  return activa
}

export function invalidateInstitutionActive(companyId: string): void {
  cache.delete(companyId)
}
