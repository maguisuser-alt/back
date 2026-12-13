/**
 * Control en el servidor de una función de Tracer para el USUARIO de la sesión (empresa + cargo).
 *
 * Usa la misma vista que `GET /settings/features` (buildFeatureView + effectiveForSession): permitida por el root,
 * no apagada por la empresa, heredada del padre cuando corresponde y recortada por las `tracerFeatures` del cargo.
 * Root pasa siempre. La empresa sale de la sesión; solo root puede indicarla en el body/query.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { buildFeatureView } from './tracer-features-admin.js'
import { mongoFeaturesStore, type FeaturesStore } from './features-update.js'
import { effectiveForSession } from './user-features.js'
import type { FeatureKey } from './features.js'

export type FeatureGuardDeps = {
  store?: FeaturesStore
  load?: (uid: string) => Promise<Record<string, boolean> | null>
}

type SessionLike = { verified?: boolean; uid?: string; role?: string; companyId?: string } | undefined | null

/** Valor efectivo de `feature` para la sesión en su empresa. */
export async function isFeatureEnabledForSession(
  session: SessionLike, companyId: string, feature: FeatureKey, deps: FeatureGuardDeps = {},
): Promise<boolean> {
  const doc = await (deps.store ?? mongoFeaturesStore).find(companyId)
  const view = buildFeatureView(doc)
  const { effective } = await effectiveForSession(session, view.effective, view.allowed, deps.load)
  return effective[feature] === true
}

function companyOf(req: Request): string {
  const s = req.session
  if (s?.role === 'root') {
    const body = req.body as Record<string, unknown> | undefined
    const fromBody = typeof body?.companyId === 'string' ? body.companyId.trim() : ''
    const fromQuery = typeof req.query?.companyId === 'string' ? req.query.companyId.trim() : ''
    return fromBody || fromQuery
  }
  return String(s?.companyId ?? '').trim()
}

export function featureDisabledBody(feature: FeatureKey, message: string) {
  return { code: 'FEATURE_DISABLED', message, details: { feature } }
}

/** Middleware: 403 FEATURE_DISABLED si la función no está activa para el usuario. */
export function requireUserFeature(feature: FeatureKey, message: string, deps: FeatureGuardDeps = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = req.session
      if (!session) { res.status(401).json({ message: 'No autorizado.', code: 'TOKEN_MISSING' }); return }
      if (session.role === 'root') { next(); return }
      const companyId = companyOf(req)
      if (!companyId) { res.status(400).json({ message: 'No fue posible identificar la empresa.' }); return }
      if (await isFeatureEnabledForSession(session, companyId, feature, deps)) { next(); return }
      res.status(403).json(featureDisabledBody(feature, message))
    } catch (err) {
      console.error('[feature-guard] No se pudo leer la configuración:', err instanceof Error ? err.message : err)
      res.status(503).json({ message: 'No se pudo verificar la configuración de la empresa. Intenta de nuevo.', code: 'SETTINGS_UNAVAILABLE' })
    }
  }
}
