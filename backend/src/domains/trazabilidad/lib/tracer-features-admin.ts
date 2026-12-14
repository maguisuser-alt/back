/**
 * Puente de trazabilidad para el admin de Klock (ADR 0011, plan §4.6–4.7) y vista para el panel root.
 *
 * `readFeatureView`/`buildFeatureView` es la ÚNICA función que calcula el valor efectivo: la usan
 * `GET /trazabilidad/api/settings/features` y el puente, así que las dos vistas no pueden divergir.
 */
import {
  FEATURE_KEYS, DEFAULT_OPERATION_TYPES_LIMIT, TURNOS_API_URL, INHERITING_KEYS, FEATURE_PARENT, readAllowed, type FeatureKey,
} from './features.js'
import { applyFeaturesUpdate, mongoFeaturesStore, SETTINGS_COLLECTION, type ApplyDeps, type FeaturesStore } from './features-update.js'
import { connectToMongo } from './mongodb.js'

/** Opciones que el admin de empresa puede cambiar (grupos de SettingsPage de Tracer más watermark*). */
export const ADMIN_TRACER_KEYS = [
  'scannerEnabled', 'markerEditor', 'whatsappCatalog',
  'addProduct', 'selectImage', 'pasteImage',
  'activityLog', 'registrarActividad',
  'whatsappUnified', 'whatsappAudio', 'whatsappDocument', 'sendWhatsapp', 'sendCorreo', 'sendEmail',
  'sheetsEnabled', 'dataImport', 'dataExport', 'dataWhatsapp',
  'watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation',
] as const satisfies readonly FeatureKey[]
export type AdminTracerKey = typeof ADMIN_TRACER_KEYS[number]

export const isAdminTracerKey = (k: string): k is AdminTracerKey => (ADMIN_TRACER_KEYS as readonly string[]).includes(k)

/** Solo las cambia el root: el puente responde 403 ROOT_ONLY_FEATURE si llegan. */
export function isRootOnlyTracerKey(k: string): boolean {
  return k === 'whatsappTrazabilidad' || k === 'locationsEnabled' || k === 'operationTypesLimit' || k.startsWith('mfe')
}

type Doc = Record<string, unknown>

export type FeatureView = {
  allowed: Record<FeatureKey, boolean>
  /** Permitida por el root Y no apagada por la empresa. */
  effective: Record<FeatureKey, boolean>
  operationTypesLimit: number
  emailTo: string
  /** Vínculo con turnos: whatsappUnified efectivo y URL del despliegue. */
  turnosLinked: boolean
}

/** Valor efectivo de cada función a partir del documento de `company_settings` (puro). */
export function buildFeatureView(doc: Doc | null): FeatureView {
  const allowed = readAllowed(doc)
  const effective = {} as Record<FeatureKey, boolean>
  for (const k of FEATURE_KEYS) {
    if (INHERITING_KEYS.includes(k)) {
      // Valor propio de la empresa si existe; si no, el de su padre (sheetsEnabled): sin migración.
      const own = doc?.[k]
      const parentOn = doc?.[FEATURE_PARENT[k] as FeatureKey] !== false
      effective[k] = allowed[k] === true && (typeof own === 'boolean' ? own : parentOn)
    } else {
      effective[k] = allowed[k] === true && doc?.[k] !== false
    }
  }
  return {
    allowed,
    effective,
    operationTypesLimit: typeof doc?.operationTypesLimit === 'number' ? doc.operationTypesLimit : DEFAULT_OPERATION_TYPES_LIMIT,
    emailTo: typeof doc?.emailTo === 'string' ? doc.emailTo : '',
    turnosLinked: effective.whatsappUnified && Boolean(TURNOS_API_URL),
  }
}

export async function readFeatureView(companyId: string, store: FeaturesStore = mongoFeaturesStore): Promise<FeatureView> {
  return buildFeatureView(await store.find(companyId))
}

export type TracerFeaturesAdminView = {
  available: boolean
  features: Partial<Record<AdminTracerKey, boolean>>
  emailTo: string | null
  operationTypesLimit: number
  integrations: { turnosLinked: boolean }
  lastChange: { at: string; actorName: string } | null
}

/**
 * Vista del admin: SOLO las claves permitidas por el root (regla de ocultar en el contrato) con su valor efectivo.
 * Si la empresa no tiene el módulo, `available=false` y nada más.
 */
export function buildAdminView(
  view: FeatureView,
  opts: { available: boolean; lastChange: { at: string; actorName: string } | null },
): TracerFeaturesAdminView {
  if (!opts.available) {
    return { available: false, features: {}, emailTo: null, operationTypesLimit: 0, integrations: { turnosLinked: false }, lastChange: opts.lastChange }
  }
  const features: Partial<Record<AdminTracerKey, boolean>> = {}
  for (const k of ADMIN_TRACER_KEYS) if (view.allowed[k]) features[k] = view.effective[k]
  return {
    available: true,
    features,
    emailTo: view.allowed.sendEmail ? view.emailTo : null,
    operationTypesLimit: view.operationTypesLimit,
    integrations: { turnosLinked: view.allowed.whatsappUnified ? view.turnosLinked : false },
    lastChange: opts.lastChange,
  }
}

/** Aplica los cambios del admin (rama admin del ADR 0010) y, si llega, el correo destinatario. */
export async function applyAdminFeatures(
  companyId: string,
  patch: Partial<Record<AdminTracerKey, boolean>>,
  emailTo: string | undefined,
  deps: ApplyDeps = {},
): Promise<void> {
  const store = deps.store ?? mongoFeaturesStore
  const body: Doc = { companyId }
  for (const k of ADMIN_TRACER_KEYS) if (typeof patch[k] === 'boolean') body[k] = patch[k]
  if (Object.keys(body).length > 1) await applyFeaturesUpdate(body, false, deps)
  if (emailTo !== undefined) {
    await store.update(companyId, { companyId, emailTo, updatedAt: (deps.now ?? (() => new Date().toISOString()))() })
    ;(deps.onWritten ?? (() => { /* sin caché propia del correo */ }))()
  }
}

// ── Vista del panel root ────────────────────────────────────────────────────
export type TracerState = {
  allowed: Record<FeatureKey, boolean>
  effective: Record<FeatureKey, boolean>
  emailTo: string
  operationTypesLimit: number
}

export function toTracerState(doc: Doc): TracerState {
  const v = buildFeatureView(doc)
  return { allowed: v.allowed, effective: v.effective, emailTo: v.emailTo, operationTypesLimit: v.operationTypesLimit }
}

/**
 * Estado de trazabilidad de varias empresas con UNA sola consulta `$in`. Las empresas sin documento en
 * `company_settings` no aparecen en el mapa (el panel usa entonces la copia de `companies`).
 */
export async function readTracerStates(companyIds: string[]): Promise<Record<string, TracerState>> {
  if (companyIds.length === 0) return {}
  const db = await connectToMongo()
  const projection: Doc = { _id: 0, companyId: 1, allowedFeatures: 1, emailTo: 1, operationTypesLimit: 1 }
  for (const k of FEATURE_KEYS) projection[k] = 1
  const docs = await db.collection(SETTINGS_COLLECTION).find({ companyId: { $in: companyIds } }, { projection }).toArray()
  const out: Record<string, TracerState> = {}
  for (const d of docs) out[String(d.companyId)] = toTracerState(d as Doc)
  return out
}
