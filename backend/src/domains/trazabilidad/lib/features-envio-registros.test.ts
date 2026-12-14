/** Envío de registros por cargo: WhatsApp (sendWhatsapp, hija de whatsappTrazabilidad) y correo (sendEmail). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readAllowed } from './features.ts'
import { buildFeatureView } from './tracer-features-admin.ts'
import { applyPositionFeatures, tracerFeatureCatalog, validateTracerFeatures } from './tracer-feature-catalog.ts'
import { effectiveForSession } from './user-features.ts'

const allowedWith = (over: Record<string, boolean>) => readAllowed({ allowedFeatures: over })
const op = { verified: true, uid: 'u1', role: 'operativo' }

test('catálogo: "Envío de registros" con WhatsApp y correo; WhatsApp solo si el root activó el WhatsApp de la empresa', () => {
  const cat = tracerFeatureCatalog(allowedWith({ whatsappTrazabilidad: true, sendEmail: true }))
  const wa = cat.find((e) => e.key === 'sendWhatsapp')!
  const mail = cat.find((e) => e.key === 'sendCorreo')!
  assert.equal(wa.group, 'Envío de registros')
  assert.equal(mail.group, 'Envío de registros')
  assert.equal(wa.label, 'Enviar registros por WhatsApp')
  assert.equal(mail.label, 'Enviar registros por correo')
  // Un cargo sin configurar empieza con los dos activados (como la empresa)
  assert.equal(wa.defaultValue, true); assert.equal(mail.defaultValue, true)
  // El envío automático es otra opción, en otro grupo
  assert.equal(cat.find((e) => e.key === 'sendEmail')!.group, 'Envíos automáticos')
  // Sin WhatsApp de la empresa no se ofrece en el cargo
  assert.ok(!tracerFeatureCatalog(allowedWith({ sendEmail: true })).some((e) => e.key === 'sendWhatsapp'))
  // whatsappTrazabilidad sigue siendo solo del root
  assert.ok(!cat.some((e) => (e.key as string) === 'whatsappTrazabilidad'))
})

test('sin migración: sendWhatsapp hereda el WhatsApp de la empresa (permitido y efectivo)', () => {
  assert.equal(allowedWith({ whatsappTrazabilidad: true }).sendWhatsapp, true)
  assert.equal(allowedWith({ whatsappTrazabilidad: false }).sendWhatsapp, false)
  assert.equal(allowedWith({ whatsappTrazabilidad: true, sendWhatsapp: false }).sendWhatsapp, false)
  const view = buildFeatureView({ allowedFeatures: { whatsappTrazabilidad: true } })
  assert.equal(view.effective.sendWhatsapp, true)
  assert.equal(buildFeatureView({ allowedFeatures: { whatsappTrazabilidad: true }, whatsappTrazabilidad: false }).effective.sendWhatsapp, false)
})

test('cargo: puede quitar WhatsApp o correo; nunca dar WhatsApp sin el de la empresa', () => {
  const allowed = allowedWith({ whatsappTrazabilidad: true, sendEmail: true })
  const view = buildFeatureView({ allowedFeatures: { whatsappTrazabilidad: true, sendEmail: true } })
  const off = applyPositionFeatures(view.effective, allowed, { sendWhatsapp: false, sendEmail: false })
  assert.equal(off.sendWhatsapp, false)
  assert.equal(off.sendEmail, false)
  assert.equal(off.whatsappTrazabilidad, true)
  const on = applyPositionFeatures(view.effective, allowed, { sendWhatsapp: true })
  assert.equal(on.sendWhatsapp, true)
  const noCompany = buildFeatureView({ allowedFeatures: {} })
  assert.equal(applyPositionFeatures(noCompany.effective, readAllowed({ allowedFeatures: {} }), { sendWhatsapp: true }).sendWhatsapp, false)
})

test('validación: se acepta sendWhatsapp en el cargo solo si la empresa tiene WhatsApp', () => {
  assert.equal(validateTracerFeatures({ sendWhatsapp: false, sendEmail: true }, allowedWith({ whatsappTrazabilidad: true, sendEmail: true })).ok, true)
  const r = validateTracerFeatures({ sendWhatsapp: true }, allowedWith({}))
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.code, 'FEATURE_NOT_ALLOWED')
})

test('por usuario: el cargo apaga el envío de registros por WhatsApp', async () => {
  const view = buildFeatureView({ allowedFeatures: { whatsappTrazabilidad: true } })
  const r = await effectiveForSession(op, view.effective, view.allowed, async () => ({ sendWhatsapp: false }))
  assert.equal(r.effective.sendWhatsapp, false)
  assert.equal(r.effective.whatsappTrazabilidad, true)
  const admin = await effectiveForSession({ ...op, role: 'admin' }, view.effective, view.allowed, async () => ({ sendWhatsapp: false }))
  assert.equal(admin.effective.sendWhatsapp, true)
})

test('sendCorreo: encendido por defecto, el root lo puede apagar y el cargo también', () => {
  // Sin configurar: permitido y en el catálogo del cargo (por defecto activado)
  assert.equal(readAllowed(null).sendCorreo, true)
  const entry = tracerFeatureCatalog(readAllowed(null)).find((e) => e.key === 'sendCorreo')!
  assert.equal(entry.defaultValue, true)
  // Root lo apaga: no sale en el cargo ni es efectivo
  const off = allowedWith({ sendCorreo: false })
  assert.equal(off.sendCorreo, false)
  assert.ok(!tracerFeatureCatalog(off).some((e) => e.key === 'sendCorreo'))
  assert.equal(validateTracerFeatures({ sendCorreo: true }, off).ok, false)
  // Cargo lo apaga
  const view = buildFeatureView({ allowedFeatures: {} })
  assert.equal(view.effective.sendCorreo, true)
  assert.equal(applyPositionFeatures(view.effective, view.allowed, { sendCorreo: false }).sendCorreo, false)
  // WhatsApp y correo son independientes
  const both = applyPositionFeatures(buildFeatureView({ allowedFeatures: { whatsappTrazabilidad: true } }).effective, allowedWith({ whatsappTrazabilidad: true }), { sendWhatsapp: false, sendCorreo: true })
  assert.equal(both.sendWhatsapp, false); assert.equal(both.sendCorreo, true)
})
