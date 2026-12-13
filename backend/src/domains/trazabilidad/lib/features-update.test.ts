/** Reglas de escritura de funciones (ADR 0010, plan §5.2 y §7.4) con un almacén en memoria. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyFeaturesUpdate, planFeaturesUpdate, type FeaturesStore } from './features-update.ts'
import { buildFeatureView } from './tracer-features-admin.ts'
import { readAllowed } from './features.ts'

type Doc = Record<string, unknown>

/** Almacén en memoria que imita `$set` con rutas anidadas (`adminPrefs.k`) y upsert. */
function memStore(initial: Doc | null = null) {
  let doc: Doc | null = initial ? structuredClone(initial) : null
  const store: FeaturesStore = {
    find: async () => (doc ? structuredClone(doc) : null),
    update: async (companyId, $set) => {
      const next: Doc = doc ? structuredClone(doc) : { companyId }
      for (const [k, v] of Object.entries($set)) {
        const [head, sub] = k.split('.')
        if (sub) {
          const cur = next[head]
          if (cur !== undefined && (typeof cur !== 'object' || cur === null)) throw new Error('Cannot create field in element')
          next[head] = { ...((cur as Doc) ?? {}), [sub]: v }
        } else next[head] = v
      }
      doc = next
    },
  }
  return { store, get doc() { return doc } }
}
const deps = (store: FeaturesStore) => ({ store, onWritten: () => {}, now: () => '2026-12-13T10:00:00.000Z' })
const root = (m: ReturnType<typeof memStore>, body: Doc) => applyFeaturesUpdate({ companyId: 'c1', ...body }, true, deps(m.store))
const admin = (m: ReturnType<typeof memStore>, body: Doc) => applyFeaturesUpdate({ companyId: 'c1', ...body }, false, deps(m.store))

// ── Tabla de la rama root ─────────────────────────────────────────────────────
test('root concede (A=no, B=sí): allowed=sí, doc[k]=true sin adminPrefs', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { sendEmail: false }, sendEmail: false })
  await root(m, { sendEmail: true })
  assert.equal((m.doc!.allowedFeatures as Doc).sendEmail, true)
  assert.equal(m.doc!.sendEmail, true)
  assert.equal(m.doc!.adminPrefs, undefined)
})

test('root mantiene (A=sí, B=sí): doc[k] SIN cambio (se conserva la elección del admin)', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { sendEmail: true, pasteImage: true }, sendEmail: true, pasteImage: false, adminPrefs: { pasteImage: false } })
  await root(m, { sendEmail: true, pasteImage: true })
  assert.equal(m.doc!.pasteImage, false)
  assert.equal(m.doc!.sendEmail, true)
  assert.deepEqual(m.doc!.adminPrefs, { pasteImage: false })
})

test('root revoca (A=sí, B=no): allowed=no, doc[k]=false y adminPrefs se llena si faltaba', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { pasteImage: true, sendEmail: true }, pasteImage: false, sendEmail: true })
  await root(m, { pasteImage: false, sendEmail: false })
  assert.equal((m.doc!.allowedFeatures as Doc).pasteImage, false)
  assert.equal(m.doc!.pasteImage, false)
  assert.equal(m.doc!.sendEmail, false) // lectores crudos: sendEmail === true ya no
  assert.deepEqual(m.doc!.adminPrefs, { pasteImage: false, sendEmail: true })
})

test('root sigue revocada (A=no, B=no) y clave no enviada: sin cambios en adminPrefs ni en lo demás', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { sendEmail: false, whatsappAudio: true }, sendEmail: false, whatsappAudio: true, adminPrefs: { sendEmail: true } })
  await root(m, { sendEmail: false })
  assert.equal(m.doc!.sendEmail, false)
  assert.deepEqual(m.doc!.adminPrefs, { sendEmail: true })
  assert.equal(m.doc!.whatsappAudio, true) // no enviada: intacta
  assert.equal((m.doc!.allowedFeatures as Doc).whatsappAudio, true)
})

test('escenario §7.4: el admin apaga, el root revoca, guarda otra cosa, concede de nuevo y se recupera la preferencia', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { pasteImage: true, sendEmail: true }, pasteImage: true, sendEmail: true })
  await admin(m, { pasteImage: false })
  assert.equal(m.doc!.pasteImage, false)
  assert.deepEqual(m.doc!.adminPrefs, { pasteImage: false })
  await root(m, { pasteImage: false, sendEmail: true }) // revoca
  assert.equal((m.doc!.allowedFeatures as Doc).pasteImage, false)
  assert.equal(m.doc!.pasteImage, false)
  assert.deepEqual(m.doc!.adminPrefs, { pasteImage: false })
  await root(m, { pasteImage: false, sendEmail: false }) // guarda otro cambio
  assert.equal(m.doc!.pasteImage, false)
  await root(m, { pasteImage: true, sendEmail: false }) // concede de nuevo
  assert.equal((m.doc!.allowedFeatures as Doc).pasteImage, true)
  assert.equal(m.doc!.pasteImage, false) // recupera la preferencia del admin
  const view = buildFeatureView(m.doc)
  assert.equal(view.allowed.pasteImage, true)
  assert.equal(view.effective.pasteImage, false) // "Permitida · Apagada por la empresa"
})

test('un guardado del root sin cambios no altera doc[k] ni adminPrefs (antes reseteaba todas las preferencias)', async () => {
  const initial = {
    companyId: 'c1', allowedFeatures: { sendEmail: true, whatsappUnified: true, addProduct: true, pasteImage: true, selectImage: true, scannerEnabled: true },
    sendEmail: true, whatsappUnified: false, addProduct: true, pasteImage: false, selectImage: true, scannerEnabled: true,
    adminPrefs: { whatsappUnified: false, pasteImage: false }, emailTo: 'admin@x.co', operationTypesLimit: 5,
  }
  const m = memStore(initial)
  // El panel envía TODAS las claves tal como están permitidas
  await root(m, { sendEmail: true, whatsappUnified: true, addProduct: true, pasteImage: true, selectImage: true, scannerEnabled: true, operationTypesLimit: 5 })
  for (const k of ['sendEmail', 'whatsappUnified', 'addProduct', 'pasteImage', 'selectImage', 'scannerEnabled']) assert.equal(m.doc![k], (initial as Doc)[k], k)
  assert.deepEqual(m.doc!.adminPrefs, initial.adminPrefs)
  assert.equal(m.doc!.emailTo, 'admin@x.co') // sin emailTo en el cuerpo: no se toca
  assert.deepEqual(buildFeatureView(m.doc).effective.whatsappUnified, false)
})

test('emailTo: el root lo fija solo si llega; vacío explícito lo vacía (el puente de root-ts decide cuándo enviarlo)', async () => {
  const m = memStore({ companyId: 'c1', emailTo: 'admin@x.co' })
  await root(m, { sendEmail: true })
  assert.equal(m.doc!.emailTo, 'admin@x.co')
  await root(m, { emailTo: ' nuevo@x.co ' })
  assert.equal(m.doc!.emailTo, 'nuevo@x.co')
})

// ── Documentos legacy / migración ────────────────────────────────────────────
test('documento legacy sin allowedFeatures ni adminPrefs: se comporta como hoy al conceder (true)', async () => {
  const m = memStore({ companyId: 'c1', sendEmail: false })
  await root(m, { sendEmail: true, whatsappUnified: true, activityLog: false })
  assert.equal(m.doc!.sendEmail, true)
  assert.equal(m.doc!.whatsappUnified, true)
  assert.equal(m.doc!.activityLog, false)
  assert.equal(m.doc!.adminPrefs, undefined)
  const a = m.doc!.allowedFeatures as Doc
  assert.equal(a.sendEmail, true)
  assert.equal(a.activityLog, false)
  assert.equal(a.addProduct, true) // default-on materializado, igual que antes
})

test('sin documento (empresa nueva): el root crea company_settings con upsert', async () => {
  const m = memStore(null)
  await root(m, { sendEmail: true, operationTypesLimit: 3 })
  assert.equal(m.doc!.companyId, 'c1')
  assert.equal(m.doc!.sendEmail, true)
  assert.equal(m.doc!.operationTypesLimit, 3)
})

test('legacy con valor guardado inconsistente (permitida pero doc[k] ausente): el root lo completa para los lectores crudos', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { sendEmail: true } })
  await root(m, { sendEmail: true })
  assert.equal(m.doc!.sendEmail, true)
})

test('datos del estado actual de producción: grant tras un revoke legacy (doc[k]=false escrito por el root viejo) vuelve a true', async () => {
  // El root viejo escribió doc[k]=false al revocar y NO guardó adminPrefs.
  const m = memStore({ companyId: 'c1', allowedFeatures: { whatsappAudio: false }, whatsappAudio: false })
  await root(m, { whatsappAudio: true })
  assert.equal(m.doc!.whatsappAudio, true)
})

test('adminPrefs guardado como null (cliente de Mongo): se reemplaza el objeto entero sin romper', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { pasteImage: true }, adminPrefs: null })
  await admin(m, { pasteImage: false })
  assert.deepEqual(m.doc!.adminPrefs, { pasteImage: false })
  const m2 = memStore({ companyId: 'c1', allowedFeatures: { pasteImage: true }, pasteImage: false, adminPrefs: null })
  await root(m2, { pasteImage: false })
  assert.deepEqual(m2.doc!.adminPrefs, { pasteImage: false })
})

test('idempotencia: repetir la misma petición deja el mismo documento (salvo updatedAt)', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { sendEmail: true, pasteImage: true }, sendEmail: true, pasteImage: true })
  const body = { sendEmail: false, pasteImage: true, operationTypesLimit: 2 }
  await root(m, body)
  const first = structuredClone(m.doc!)
  await root(m, body)
  assert.deepEqual(m.doc, first)
  await admin(m, { pasteImage: false })
  const afterAdmin = structuredClone(m.doc!)
  await admin(m, { pasteImage: false })
  assert.deepEqual(m.doc, afterAdmin)
})

// ── Rama admin ───────────────────────────────────────────────────────────────
test('admin: escribe doc[k] y adminPrefs solo en las claves permitidas; las no permitidas NO se escriben', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { addProduct: true } })
  const out = await admin(m, { addProduct: false, sendEmail: true, activityLog: true, noExiste: true })
  assert.equal(m.doc!.addProduct, false)
  assert.equal('sendEmail' in m.doc!, false) // antes se escribía false
  assert.equal('activityLog' in m.doc!, false)
  assert.deepEqual(m.doc!.adminPrefs, { addProduct: false })
  assert.equal('adminPrefs.addProduct' in out, false) // la respuesta no filtra preferencias internas
  assert.equal(out.addProduct, false)
  // no cambia lo que el root permitió
  assert.deepEqual(readAllowed(m.doc).sendEmail, false)
})

test('admin no puede tocar allowedFeatures ni operationTypesLimit ni emailTo por esta ruta', async () => {
  const m = memStore({ companyId: 'c1', allowedFeatures: { addProduct: true }, operationTypesLimit: 2, emailTo: 'a@b.co' })
  await admin(m, { addProduct: true, allowedFeatures: { sendEmail: true }, operationTypesLimit: 99, emailTo: 'otro@x.co' })
  assert.deepEqual(m.doc!.allowedFeatures, { addProduct: true })
  assert.equal(m.doc!.operationTypesLimit, 2)
  assert.equal(m.doc!.emailTo, 'a@b.co')
})

test('el plan es puro: no muta el documento recibido', () => {
  const existing = { companyId: 'c1', allowedFeatures: { pasteImage: true }, pasteImage: true, adminPrefs: { pasteImage: true } }
  const copy = structuredClone(existing)
  planFeaturesUpdate(existing, { companyId: 'c1', pasteImage: false }, true, 'x')
  planFeaturesUpdate(existing, { companyId: 'c1', pasteImage: false }, false, 'x')
  assert.deepEqual(existing, copy)
})

test('paridad GET /features: effective = allowed && doc[k] !== false', () => {
  const doc = { allowedFeatures: { sendEmail: true, whatsappUnified: true, activityLog: false }, sendEmail: true, whatsappUnified: false }
  const v = buildFeatureView(doc)
  assert.equal(v.effective.sendEmail, true)
  assert.equal(v.effective.whatsappUnified, false)
  assert.equal(v.effective.activityLog, false)
  assert.equal(v.effective.addProduct, true) // default-on
  assert.equal(v.operationTypesLimit, 0)
  assert.equal(v.emailTo, '')
  assert.equal(buildFeatureView(null).effective.sendEmail, false)
})
