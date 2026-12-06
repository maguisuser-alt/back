import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickColumns } from './pick-columns.js'

const t = { headers: ['Código', 'Desc', 'Cant', 'Precio'], rows: [['A1', 'Tornillo', '5', '10'], ['B2', 'Tuerca']] }

test('pickColumns deja solo las columnas elegidas, en el orden pedido', () => {
  assert.deepEqual(pickColumns(t, [2, 0]), { headers: ['Cant', 'Código'], rows: [['5', 'A1'], ['', 'B2']] })
})
test('pickColumns reordena todas las columnas', () => {
  assert.deepEqual(pickColumns(t, [3, 2, 1, 0]).headers, ['Precio', 'Cant', 'Desc', 'Código'])
  assert.equal(pickColumns(t, [0, 1, 2, 3]), t)
})
test('pickColumns sin selección válida devuelve la tabla completa', () => {
  assert.equal(pickColumns(t, undefined), t)
  assert.equal(pickColumns(t, []), t)
  assert.equal(pickColumns(t, [9, -1, 'x', 1.5]), t)
})
test('pickColumns ignora índices repetidos o fuera de rango', () => {
  assert.deepEqual(pickColumns(t, [1, 1, 7]).headers, ['Desc'])
})
