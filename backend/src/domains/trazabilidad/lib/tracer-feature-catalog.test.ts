/** Funciones de Tracer por cargo (ADR 0015): catálogo, validación y valor efectivo. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FEATURE_KEYS, readAllowed, type FeatureKey } from './features.ts'
import { buildFeatureView } from './tracer-features-admin.ts'
import { applyPositionFeatures, readPositionFeatures, tracerFeatureCatalog, validateTracerFeatures } from './tracer-feature-catalog.ts'
import { effectiveForSession, sessionPositionFeatures } from './user-features.ts'

const allowedAll = readAllowed({ allowedFeatures: Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) })

test('catálogo: solo lo que el root permitió, con padre y valor por defecto', () => {
  const allowed = readAllowed({ allowedFeatures: { sendEmail: true, scannerEnabled: false, watermark: true } })
  const keys = tracerFeatureCatalog(allowed).map((e) => e.key)
  assert.ok(keys.includes('sendEmail') && keys.includes('watermark') && keys.includes('watermarkDate'))
  assert.ok(!keys.includes('scannerEnabled') && !keys.includes('sheetsEnabled'))
  const date = tracerFeatureCatalog(allowed).find((e) => e.key === 'watermarkDate')!
  assert.equal(date.parent, 'watermark'); assert.equal(date.defaultValue, true)
  assert.equal(tracerFeatureCatalog(allowed).find((e) => e.key === 'sendEmail')!.defaultValue, false)
  assert.ok(!keys.includes('locationsEnabled' as never))
})

test('validación: INVALID_FEATURE, ROOT_ONLY_FEATURE, FEATURE_NOT_ALLOWED y caso feliz', () => {
  const allowed = readAllowed({ allowedFeatures: { sendEmail: false } })
  const bad = (v: unknown) => validateTracerFeatures(v, allowed) as any
  assert.equal(bad([]).code, 'INVALID_FEATURE')
  assert.equal(bad('x').code, 'INVALID_FEATURE')
  assert.equal(bad({ nope: true }).code, 'INVALID_FEATURE')
  assert.equal(bad({ scannerEnabled: 'si' }).code, 'INVALID_FEATURE')
  const ro = bad({ whatsappTrazabilidad: true, mfeX: true })
  assert.equal(ro.code, 'ROOT_ONLY_FEATURE'); assert.deepEqual(ro.details.keys, ['whatsappTrazabilidad', 'mfeX'])
  const na = bad({ sendEmail: true, scannerEnabled: false })
  assert.equal(na.code, 'FEATURE_NOT_ALLOWED'); assert.deepEqual(na.details.keys, ['sendEmail'])
  assert.deepEqual(bad({ scannerEnabled: false }), { ok: true, value: { scannerEnabled: false } })
  assert.deepEqual(bad(null), { ok: true, value: null })
})

test('efectivo: cargo apaga una clave; claves ausentes conservan la empresa; el root no permitido nunca es true', () => {
  const allowed = readAllowed({ allowedFeatures: { sendEmail: true } }) // sendEmail permitido; sheets no
  const view = buildFeatureView({ allowedFeatures: { sendEmail: true } })
  const eff = applyPositionFeatures(view.effective, allowed, { scannerEnabled: false, sheetsEnabled: true, sendEmail: true })
  assert.equal(eff.scannerEnabled, false)
  assert.equal(eff.sheetsEnabled, false) // root no permitió → nunca true
  assert.equal(eff.sendEmail, true)
  assert.equal(eff.addProduct, view.effective.addProduct)
  assert.equal(applyPositionFeatures(view.effective, allowed, null), view.effective)
})

test('readPositionFeatures descarta basura y vacíos', () => {
  assert.equal(readPositionFeatures(null), null)
  assert.equal(readPositionFeatures({}), null)
  assert.equal(readPositionFeatures([true]), null)
  assert.deepEqual(readPositionFeatures({ scannerEnabled: false, x: true, markerEditor: 'no' }), { scannerEnabled: false })
})

test('por sesión: sin uid, admin, root o no verificada → sin cambios (no consulta el cargo)', async () => {
  let calls = 0
  const load = async () => { calls++; return { scannerEnabled: false } }
  const view = buildFeatureView(null)
  for (const s of [undefined, { verified: true, role: 'operativo' }, { verified: true, uid: 'u', role: 'admin' }, { verified: true, uid: 'u', role: 'root' }, { verified: false, uid: 'u', role: 'operativo' }]) {
    const r = await effectiveForSession(s as never, view.effective, view.allowed, load)
    assert.equal(r.perUser, false); assert.equal(r.effective.scannerEnabled, true)
  }
  assert.equal(calls, 0)
  const r = await effectiveForSession({ verified: true, uid: 'u', role: 'operativo' }, view.effective, view.allowed, load)
  assert.equal(r.perUser, true); assert.equal(r.effective.scannerEnabled, false); assert.equal(calls, 1)
  // falla de lectura → falla abierta
  assert.equal(await sessionPositionFeatures({ verified: true, uid: 'u', role: 'operativo' }, async () => { throw new Error('x') }), null)
})

test('FeatureKey de ejemplo compila', () => { const k: FeatureKey = 'sendEmail'; assert.ok(k) })
