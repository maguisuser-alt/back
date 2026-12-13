import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildRootTracerSettings, flattenTracerState, ROOT_OPTIONAL_BOOLEAN_KEYS } from './root-tracer.ts'
import { toTracerState } from '../../trazabilidad/lib/tracer-features-admin.ts'

test('claves nuevas (locationsEnabled, watermark*) solo se incluyen si llegan como booleanos', () => {
  const viejo = buildRootTracerSettings({ sendEmail: true, activityLog: false }, '')
  for (const k of ROOT_OPTIONAL_BOOLEAN_KEYS) {
    assert.equal(k in viejo.copy, false, `${k} no debe existir en la copia`)
    assert.equal(k in viejo.sync, false, `${k} no debe viajar a company_settings`)
  }
  const nuevo = buildRootTracerSettings({ locationsEnabled: false, watermark: true, watermarkDate: false, watermarkTime: 'x', watermarkLocation: undefined }, '')
  assert.equal(nuevo.copy.locationsEnabled, false)
  assert.equal(nuevo.copy.watermark, true)
  assert.equal(nuevo.copy.watermarkDate, false)
  assert.equal('watermarkTime' in nuevo.copy, false) // cadena: se descarta
  assert.equal('watermarkLocation' in nuevo.copy, false)
  assert.equal(nuevo.sync.watermark, true)
})

test('emailTo solo viaja a company_settings si cambió respecto a la copia anterior', () => {
  const igual = buildRootTracerSettings({ emailTo: ' bodega@x.co ' }, 'bodega@x.co')
  assert.equal(igual.emailChanged, false)
  assert.equal('emailTo' in igual.sync, false)
  assert.equal(igual.copy.emailTo, 'bodega@x.co') // la copia siempre registra la decisión
  // el root vacío contra copia vacía (panel que no tiene correo): no pisa el correo del admin
  const vacio = buildRootTracerSettings({ sendEmail: true }, undefined)
  assert.equal(vacio.emailChanged, false)
  assert.equal('emailTo' in vacio.sync, false)
  const cambia = buildRootTracerSettings({ emailTo: 'nuevo@x.co' }, 'viejo@x.co')
  assert.equal(cambia.sync.emailTo, 'nuevo@x.co')
  // vaciarlo a propósito sí se propaga
  const limpia = buildRootTracerSettings({ emailTo: '' }, 'viejo@x.co')
  assert.equal(limpia.sync.emailTo, '')
  assert.equal(buildRootTracerSettings({ emailTo: 'a@b.co' }, undefined).sync.emailTo, 'a@b.co')
})

test('la copia conserva la forma de siempre (booleanos, predeterminados encendidos y límite)', () => {
  const { copy } = buildRootTracerSettings({ operationTypesLimit: 3.6, scannerEnabled: false, mfeEnabled: 1 }, '')
  assert.equal(copy.scannerEnabled, false)
  assert.equal(copy.addProduct, true) // panel viejo que no la envía no la apaga
  assert.equal(copy.pasteImage, true)
  assert.equal(copy.operationTypesLimit, 4)
  assert.equal(copy.mfeEnabled, true)
  assert.equal(copy.sheetsEnabled, false)
  assert.equal(buildRootTracerSettings({ operationTypesLimit: -1 }, '').copy.operationTypesLimit, 0)
  assert.equal(buildRootTracerSettings({ operationTypesLimit: 'x' }, '').copy.operationTypesLimit, 0)
})

test('flattenTracerState: allowed por clave, límite y correo', () => {
  const flat = flattenTracerState(toTracerState({ allowedFeatures: { sendEmail: true }, emailTo: 'a@b.co', operationTypesLimit: 2 }))
  assert.equal(flat['allowed.sendEmail'], true)
  assert.equal(flat['allowed.whatsappAudio'], false)
  assert.equal(flat.operationTypesLimit, 2)
  assert.equal(flat.emailTo, 'a@b.co')
})
