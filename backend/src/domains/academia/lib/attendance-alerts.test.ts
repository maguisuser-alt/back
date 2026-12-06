import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decidirAlerta, mensajeAlerta, nivelAlerta, rachaAusencias } from './attendance-alerts.js'

test('racha de ausencias: una tardanza la corta', () => {
  assert.equal(rachaAusencias([{ estado: 'tardanza' }, { estado: 'ausente' }, { estado: 'ausente' }]), 0)
  assert.equal(rachaAusencias([{ estado: 'ausente' }, { estado: 'ausente' }, { estado: 'presente' }, { estado: 'ausente' }]), 2)
  assert.equal(rachaAusencias([{ estado: 'ausente' }, { estado: 'justificado' }, { estado: 'ausente' }]), 1, 'la excusa aprobada corta la racha')
  assert.equal(rachaAusencias([]), 0)
})

test('racha 3 con umbral 3 → crear', () => {
  assert.equal(decidirAlerta(3, 3, null), 'crear')
  assert.equal(decidirAlerta(2, 3, null), 'nada')
})

test('alerta abierta con la misma racha → nada (no se duplica al guardar dos veces)', () => {
  assert.equal(decidirAlerta(3, 3, { resuelta: false, detalles: { faltasConsecutivas: 3 } }), 'nada')
})

test('racha mayor → actualizar', () => {
  assert.equal(decidirAlerta(4, 3, { detalles: { faltasConsecutivas: 3 } }), 'actualizar')
})

test('alerta resuelta → se crea una nueva', () => {
  assert.equal(decidirAlerta(3, 3, { resuelta: true, detalles: { faltasConsecutivas: 3 } }), 'crear')
})

test('nivel critical con umbral + 2', () => {
  assert.equal(nivelAlerta(3, 3), 'warning')
  assert.equal(nivelAlerta(4, 3), 'warning')
  assert.equal(nivelAlerta(5, 3), 'critical')
  assert.equal(mensajeAlerta('Ana', 5), 'Ana tiene 5 faltas consecutivas.')
})
