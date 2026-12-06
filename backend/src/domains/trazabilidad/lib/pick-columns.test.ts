import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickColumns } from './pick-columns.js'

const t = { headers: ['Código', 'Desc', 'Cant', 'Precio'], rows: [['A1', 'Tornillo', '5', '10'], ['B2', 'Tuerca']] }

test('pickColumns deja solo las columnas elegidas, en el orden del documento', () => {
  assert.deepEqual(pickColumns(t, [2, 0]), { headers: ['Código', 'Cant'], rows: [['A1', '5'], ['B2', '']] })
})
test('pickColumns sin selección válida devuelve la tabla completa', () => {
  assert.equal(pickColumns(t, undefined), t)
  assert.equal(pickColumns(t, []), t)
  assert.equal(pickColumns(t, [9, -1, 'x', 1.5]), t)
})
test('pickColumns ignora índices repetidos o fuera de rango', () => {
  assert.deepEqual(pickColumns(t, [1, 1, 7]).headers, ['Desc'])
})
