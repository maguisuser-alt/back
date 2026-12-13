/** O1/O4: hijos con padre apagado, claves dataImport/dataExport con herencia de sheetsEnabled y control por usuario. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { Server } from 'node:http'
import { FEATURE_KEYS, cascadeParents, readAllowed } from './features.ts'
import { buildFeatureView, toTracerState, ADMIN_TRACER_KEYS } from './tracer-features-admin.ts'
import { applyPositionFeatures, tracerFeatureCatalog, validateTracerFeatures } from './tracer-feature-catalog.ts'
import { planFeaturesUpdate, type FeaturesStore } from './features-update.ts'
import { effectiveForSession } from './user-features.ts'
import { requireUserFeature } from './feature-guard.ts'

const allowedWith = (over: Record<string, boolean>) => readAllowed({ allowedFeatures: over })

test('catálogo: hijos sin padre permitido no salen (marca de agua y WhatsApp)', () => {
  const a = allowedWith({ watermark: false, whatsappUnified: false, whatsappAudio: true, whatsappCatalog: true, whatsappDocument: true })
  const keys = tracerFeatureCatalog(a).map((e) => e.key)
  for (const k of ['watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation', 'whatsappUnified', 'whatsappAudio', 'whatsappCatalog', 'whatsappDocument']) {
    assert.ok(!keys.includes(k as never), k)
  }
  const b = allowedWith({ whatsappUnified: true, whatsappAudio: true })
  const kb = tracerFeatureCatalog(b).map((e) => e.key)
  assert.ok(kb.includes('whatsappAudio') && kb.includes('watermarkDate'))
})

test('catálogo: dataImport/dataExport en el grupo Documentos con padre sheetsEnabled; sheetsEnabled renombrada', () => {
  const cat = tracerFeatureCatalog(allowedWith({ sheetsEnabled: true }))
  const imp = cat.find((e) => e.key === 'dataImport')!
  const exp = cat.find((e) => e.key === 'dataExport')!
  assert.equal(imp.group, 'Documentos'); assert.equal(imp.parent, 'sheetsEnabled')
  assert.equal(exp.group, 'Documentos'); assert.equal(exp.parent, 'sheetsEnabled')
  assert.equal(cat.find((e) => e.key === 'sheetsEnabled')!.label, 'Base de datos (DATA)')
  assert.ok(!tracerFeatureCatalog(allowedWith({ sheetsEnabled: false })).some((e) => e.key === 'dataImport'))
})

test('validación de cargos: hijo con padre no permitido → FEATURE_NOT_ALLOWED', () => {
  const a = allowedWith({ watermark: false, watermarkDate: true })
  const r = validateTracerFeatures({ watermarkDate: true }, a)
  assert.equal(r.ok, false)
  if (!r.ok) assert.equal(r.code, 'FEATURE_NOT_ALLOWED')
  assert.equal(validateTracerFeatures({ dataImport: true }, allowedWith({ sheetsEnabled: false })).ok, false)
  assert.equal(validateTracerFeatures({ dataImport: true }, allowedWith({ sheetsEnabled: true })).ok, true)
})

test('herencia: sin valor propio, dataImport/dataExport toman el de sheetsEnabled (permitido y efectivo)', () => {
  const on = buildFeatureView({ allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true })
  assert.equal(on.allowed.dataImport, true); assert.equal(on.effective.dataExport, true)
  const off = buildFeatureView({ allowedFeatures: { sheetsEnabled: false } })
  assert.equal(off.allowed.dataImport, false); assert.equal(off.effective.dataImport, false)
  // permitido pero la empresa apagó Sheets: heredan apagado
  const apagada = buildFeatureView({ allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: false })
  assert.equal(apagada.effective.dataImport, false)
  // valor propio manda sobre la herencia
  const propio = buildFeatureView({ allowedFeatures: { sheetsEnabled: true, dataImport: false }, sheetsEnabled: true, dataExport: false })
  assert.equal(propio.allowed.dataImport, false); assert.equal(propio.effective.dataImport, false)
  assert.equal(propio.effective.dataExport, false); assert.equal(propio.effective.sheetsEnabled, true)
  // documento inexistente y documento viejo con null guardado
  assert.equal(buildFeatureView(null).effective.dataImport, false)
  assert.equal(buildFeatureView({ allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true, dataImport: null }).effective.dataImport, true)
})

test('root: un panel viejo (sin dataImport/dataExport) no congela la herencia en allowedFeatures', () => {
  const existing = { companyId: 'c', allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true }
  const plan = planFeaturesUpdate(existing, { companyId: 'c', sheetsEnabled: false }, true, '2026-01-01T00:00:00Z')
  const af = plan.$set.allowedFeatures as Record<string, boolean>
  assert.equal(af.sheetsEnabled, false)
  assert.ok(!('dataImport' in af) && !('dataExport' in af))
  const v = buildFeatureView({ ...existing, ...plan.$set })
  assert.equal(v.allowed.dataImport, false)
  // un panel nuevo que sí las envía las guarda
  const plan2 = planFeaturesUpdate(existing, { companyId: 'c', sheetsEnabled: true, dataImport: true, dataExport: false }, true, 'x')
  const af2 = plan2.$set.allowedFeatures as Record<string, boolean>
  assert.equal(af2.dataImport, true); assert.equal(af2.dataExport, false)
  assert.equal(buildFeatureView({ ...existing, ...plan2.$set }).effective.dataExport, false)
})

test('empresas existentes sin cambios: todas las claves anteriores conservan su valor', () => {
  const doc = { allowedFeatures: { sheetsEnabled: true, sendEmail: true, whatsappUnified: true, whatsappDocument: true }, sheetsEnabled: true, sendEmail: true, whatsappUnified: true, whatsappDocument: true }
  const v = buildFeatureView(doc)
  assert.equal(v.effective.sheetsEnabled, true); assert.equal(v.effective.whatsappDocument, true)
  assert.equal(v.effective.watermark, true)
  assert.ok(FEATURE_KEYS.includes('dataImport') && ADMIN_TRACER_KEYS.includes('dataExport'))
})

test('cascada: applyPositionFeatures y effectiveForSession apagan hijos con padre apagado', () => {
  const allowed = allowedWith({ whatsappUnified: true, whatsappDocument: true, sheetsEnabled: true, dataExport: true })
  const eff = { ...allowed }
  const out = applyPositionFeatures(eff, allowed, { whatsappUnified: false })
  assert.equal(out.whatsappUnified, false); assert.equal(out.whatsappDocument, false)
  const out2 = applyPositionFeatures(eff, allowed, { sheetsEnabled: false, dataExport: true })
  assert.equal(out2.dataExport, false)
  assert.equal(cascadeParents({ ...eff, watermark: false }).watermarkDate, false)
})

test('effectiveForSession: sin cargo también apaga hijos huérfanos; no muta la entrada', async () => {
  const allowed = allowedWith({ whatsappUnified: true, whatsappDocument: true })
  const eff = { ...allowed, whatsappUnified: false }
  const r = await effectiveForSession({ verified: true, uid: 'u', role: 'admin' }, eff, allowed)
  assert.equal(r.effective.whatsappDocument, false)
  assert.equal(eff.whatsappDocument, true)
  assert.equal(r.perUser, false)
})

test('toTracerState({}): valores por defecto de empresa sin documento', () => {
  const s = toTracerState({})
  assert.equal(s.allowed.watermark, true); assert.equal(s.allowed.sheetsEnabled, false); assert.equal(s.allowed.dataImport, false)
})

// ── Middleware requireUserFeature ──
async function withApp(doc: Record<string, unknown> | null, cargo: Record<string, boolean> | null, fn: (base: string) => Promise<void>, failStore = false) {
  const store: FeaturesStore = {
    find: async () => { if (failStore) throw new Error('db caída'); return doc },
    update: async () => { /* no-op */ },
  }
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { const s = req.header('x-sess'); if (s) req.session = JSON.parse(s); next() })
  app.post('/x', requireUserFeature('dataImport', 'Sin permiso', { store, load: async () => cargo }), (_q, r) => { r.json({ ok: true }) })
  let server!: Server
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  try { await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`) } finally { await new Promise((r) => server.close(r)) }
}
const call = (base: string, sess?: object, body: object = {}) => fetch(`${base}/x`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sess ? { 'x-sess': JSON.stringify(sess) } : {}) }, body: JSON.stringify(body) })
const docOn = { allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true }

test('guard: empresa con DATA encendida → pasa (hereda); empresa sin DATA → 403 FEATURE_DISABLED con details.feature', async () => {
  await withApp(docOn, null, async (base) => {
    assert.equal((await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'operativo' })).status, 200)
  })
  await withApp({ allowedFeatures: {} }, null, async (base) => {
    const r = await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'admin' })
    assert.equal(r.status, 403)
    const j = await r.json() as { code: string; message: string; details: { feature: string } }
    assert.equal(j.code, 'FEATURE_DISABLED'); assert.equal(j.details.feature, 'dataImport'); assert.ok(j.message)
  })
})

test('guard: el cargo puede apagar dataImport; el admin y root no se ven afectados por cargos', async () => {
  await withApp(docOn, { dataImport: false }, async (base) => {
    assert.equal((await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'operativo', verified: true, uid: 'u1' })).status, 403)
    assert.equal((await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'admin', verified: true, uid: 'u1' })).status, 200)
    assert.equal((await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'root' })).status, 200)
  })
})

test('guard: sin sesión 401; error de lectura 503 sin exponer detalles', async () => {
  await withApp(docOn, null, async (base) => { assert.equal((await call(base)).status, 401) })
  await withApp(docOn, null, async (base) => {
    const r = await call(base, { sessionId: 's', companyId: 'c1', user: 'u', role: 'operativo' })
    assert.equal(r.status, 503)
    assert.ok(!JSON.stringify(await r.json()).includes('caída'))
  }, true)
})

test('dataWhatsapp: hija de sheetsEnabled, hereda y no depende de whatsappUnified/whatsappDocument', () => {
  const cat = tracerFeatureCatalog(allowedWith({ sheetsEnabled: true, whatsappUnified: false }))
  const e = cat.find((x) => x.key === 'dataWhatsapp')!
  assert.equal(e.group, 'Documentos'); assert.equal(e.parent, 'sheetsEnabled'); assert.equal(e.label, 'Enviar documentos por WhatsApp')
  assert.ok(!tracerFeatureCatalog(allowedWith({ sheetsEnabled: false })).some((x) => x.key === 'dataWhatsapp'))
  const v = buildFeatureView({ allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true })
  assert.equal(v.effective.dataWhatsapp, true)
  assert.equal(buildFeatureView({ allowedFeatures: { sheetsEnabled: true, dataWhatsapp: false }, sheetsEnabled: true }).effective.dataWhatsapp, false)
  assert.equal(buildFeatureView({ allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: false }).effective.dataWhatsapp, false)
  const a = allowedWith({ sheetsEnabled: true })
  assert.equal(applyPositionFeatures({ ...a }, a, { sheetsEnabled: false, dataWhatsapp: true }).dataWhatsapp, false)
  assert.equal(validateTracerFeatures({ dataWhatsapp: true }, allowedWith({ sheetsEnabled: false })).ok, false)
  assert.equal(validateTracerFeatures({ dataWhatsapp: true }, a).ok, true)
})
