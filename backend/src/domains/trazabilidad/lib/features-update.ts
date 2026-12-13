/**
 * Actualización de las funciones (feature flags) de trazabilidad en `company_settings` (ADR 0010).
 *
 * `planFeaturesUpdate` es PURA y concentra las reglas de la §5.2 del plan; `applyFeaturesUpdate` lee, planifica
 * y escribe con un almacén inyectable (Mongo por defecto).
 *
 * Rama root (define QUÉ se permite; actúa por diferencia contra `allowedFeatures`):
 *   concede (A=no, B=sí)   → allowed=sí, doc[k] = adminPrefs[k] ?? true
 *   mantiene (A=sí, B=sí)  → doc[k] SIN cambio (se conserva la elección del admin)
 *   revoca (A=sí, B=no)    → allowed=no, doc[k]=false (lectores crudos), adminPrefs[k] ← doc[k] si faltaba
 *   sigue revocada         → doc[k]=false
 *   clave no enviada       → nada
 * Rama admin (decide si usa lo permitido): escribe doc[k] y adminPrefs[k] solo en claves permitidas; las demás
 * no se tocan (antes se escribía false; el valor efectivo ya era false).
 *
 * Migración: no hay script. Un documento sin `adminPrefs` se comporta como antes al conceder (true); `adminPrefs`
 * se va llenando solo con las ediciones del admin y con las revocaciones del root. Es idempotente: repetir la
 * misma petición produce el mismo documento.
 */
import { connectToMongo } from './mongodb.js'
import { FEATURE_KEYS, INHERITING_KEYS, readAllowed, type FeatureKey } from './features.js'

export const SETTINGS_COLLECTION = 'company_settings'

type Doc = Record<string, unknown>

export type FeaturesStore = {
  find(companyId: string): Promise<Doc | null>
  /** `$set` con upsert por `companyId`. */
  update(companyId: string, $set: Doc): Promise<void>
}

export const mongoFeaturesStore: FeaturesStore = {
  async find(companyId) {
    const db = await connectToMongo()
    return (await db.collection(SETTINGS_COLLECTION).findOne({ companyId })) as Doc | null
  },
  async update(companyId, $set) {
    const db = await connectToMongo()
    await db.collection(SETTINGS_COLLECTION).updateOne({ companyId }, { $set }, { upsert: true })
  },
}

const isPlainObject = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v)

export type FeaturesPlan = {
  /** Documento `$set` completo (incluye rutas `adminPrefs.<k>`). */
  $set: Doc
  /** Lo que se devuelve al cliente en `PUT /features`: el `$set` sin las preferencias internas. */
  response: Doc
}

export function planFeaturesUpdate(existing: Doc | null, body: Doc, isRoot: boolean, nowIso: string): FeaturesPlan {
  const companyId = String(body.companyId)
  const allowed = readAllowed(existing)
  const prefs: Doc = isPlainObject(existing?.adminPrefs) ? (existing!.adminPrefs as Doc) : {}
  const prefsChanges: Doc = {}
  const $set: Doc = { companyId, updatedAt: nowIso }

  if (isRoot) {
    const newAllowed = {} as Record<FeatureKey, boolean>
    for (const k of FEATURE_KEYS) {
      const b = body[k]
      if (typeof b !== 'boolean') { newAllowed[k] = allowed[k]; continue }
      newAllowed[k] = b
      const a = allowed[k]
      const stored = existing?.[k]
      if (!a && b) {
        $set[k] = typeof prefs[k] === 'boolean' ? prefs[k] : true
      } else if (a && b) {
        // Se conserva la elección del admin. Solo se completa si el valor guardado faltaba (documento legacy):
        // los lectores crudos (sendEmail, whatsappUnified) leen `doc[k] === true`.
        if (typeof stored !== 'boolean') $set[k] = typeof prefs[k] === 'boolean' ? prefs[k] : true
      } else {
        $set[k] = false
        if (a && typeof prefs[k] !== 'boolean' && typeof stored === 'boolean') prefsChanges[k] = stored
      }
    }
    // Las claves que heredan del padre y no se enviaron no se fijan: siguen heredando (si no, un panel viejo
    // congelaría su valor y dejaría de seguir a sheetsEnabled).
    const storedAllowed = isPlainObject(existing?.allowedFeatures) ? (existing!.allowedFeatures as Doc) : {}
    const toStore: Doc = { ...newAllowed }
    for (const k of INHERITING_KEYS) {
      if (typeof body[k] !== 'boolean' && typeof storedAllowed[k] !== 'boolean') delete toStore[k]
    }
    $set.allowedFeatures = toStore
    if (typeof body.operationTypesLimit === 'number' && body.operationTypesLimit >= 0) {
      $set.operationTypesLimit = Math.round(body.operationTypesLimit)
    }
    if (typeof body.emailTo === 'string') $set.emailTo = body.emailTo.trim()
  } else {
    for (const k of FEATURE_KEYS) {
      const b = body[k]
      if (typeof b === 'boolean' && allowed[k]) {
        $set[k] = b
        prefsChanges[k] = b
      }
    }
  }

  const response: Doc = { ...$set }
  const changed = Object.keys(prefsChanges)
  if (changed.length) {
    if (existing && 'adminPrefs' in existing && !isPlainObject(existing.adminPrefs)) {
      // adminPrefs guardado como null (el cliente guarda null por undefined): no admite rutas anidadas.
      $set.adminPrefs = { ...prefsChanges }
    } else {
      for (const k of changed) $set[`adminPrefs.${k}`] = prefsChanges[k]
    }
    $set.adminPrefsUpdatedAt = nowIso
  }
  return { $set, response }
}

export type ApplyDeps = {
  store?: FeaturesStore
  /** Se llama tras escribir (la caché de whatsappUnified dura 30 s por proceso). */
  onWritten?: () => void
  now?: () => string
}

function defaultOnWritten() {
  import('../routes/whatsapp-web.js').then((m) => m.resetUnifiedCache?.()).catch(() => { /* noop */ })
}

/** Aplica el cambio y devuelve lo que se escribió (sin las preferencias internas). */
export async function applyFeaturesUpdate(body: Doc, isRoot: boolean, deps: ApplyDeps = {}): Promise<Doc> {
  const store = deps.store ?? mongoFeaturesStore
  const companyId = String(body.companyId)
  const existing = await store.find(companyId)
  const plan = planFeaturesUpdate(existing, { ...body, companyId }, isRoot, (deps.now ?? (() => new Date().toISOString()))())
  await store.update(companyId, plan.$set)
  ;(deps.onWritten ?? defaultOnWritten)()
  return plan.response
}
