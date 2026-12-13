/**
 * Funciones de Tracer efectivas por usuario (ADR 0015). Une el valor de la empresa con las
 * `tracerFeatures` del cargo del usuario (caché de 15 s de klock-access, kill switch KLOCK_ACCESS_ENFORCEMENT).
 *
 * Solo actúa con sesión verificada con `uid` y rol que no sea admin/root; sesiones legacy (sin uid), admin,
 * root, cargos sin `tracerFeatures` o cualquier fallo de lectura → exactamente el valor de la empresa.
 */
import { getKlockTracerFeatures } from '../../turnos/lib/klock-access.js'
import { applyPositionFeatures, readPositionFeatures } from './tracer-feature-catalog.js'
import type { AdminTracerKey } from './tracer-features-admin.js'
import { cascadeParents, type FeatureKey } from './features.js'

type SessionLike = { verified?: boolean; uid?: string; role?: string } | undefined | null

/** Mapa del cargo del usuario de la sesión, o null si no corresponde aplicar nada. */
export async function sessionPositionFeatures(
  session: SessionLike,
  load: (uid: string) => Promise<Record<string, boolean> | null> = getKlockTracerFeatures,
): Promise<Partial<Record<AdminTracerKey, boolean>> | null> {
  if (!session || !session.verified || !session.uid) return null
  if (session.role === 'admin' || session.role === 'root') return null
  try { return readPositionFeatures(await load(session.uid)) } catch { return null }
}

export async function effectiveForSession(
  session: SessionLike,
  effective: Record<FeatureKey, boolean>,
  allowed: Record<FeatureKey, boolean>,
  load?: (uid: string) => Promise<Record<string, boolean> | null>,
): Promise<{ effective: Record<FeatureKey, boolean>; perUser: boolean }> {
  const cargo = await sessionPositionFeatures(session, load)
  // Hijos con padre apagado quedan apagados también sin cargo (vista efectiva coherente con el panel root).
  if (!cargo) return { effective: cascadeParents(effective), perUser: false }
  return { effective: applyPositionFeatures(effective, allowed, cargo), perUser: true }
}
