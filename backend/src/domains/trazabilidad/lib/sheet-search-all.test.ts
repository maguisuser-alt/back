import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchAllSheets } from './sheet-search-all.js'

const sheets = [
  { id: 's1', sheetName: 'Inventario', primary: true, columns: ['Código', 'Descripción', 'Bodega'], rows: [['A100', 'Nevera', 'B1'], ['A1000', 'Lavadora', 'B2'], ['X9', 'Repuesto A100', 'B3']] },
  { id: 's2', sheetName: 'Despachos', columns: ['Guía', 'Producto'], rows: [['G-1', 'A100'], ['G-2', 'Z7']] },
  { id: 's3', sheetName: 'Vacía', columns: ['A'], rows: [] },
]

test('dice en qué tabla, fila y columna está el dato', () => {
  const r = searchAllSheets(sheets, 'a100')
  assert.equal(r.total, 4)
  const first = r.results[0]
  assert.equal(first.sheetName, 'Inventario')
  assert.equal(first.sheetRow, 2, 'fila 2 de la hoja (la 1 es el encabezado)')
  assert.deepEqual(first.cells.map((c) => [c.column, c.exact]), [['Código', true]])
  const desp = r.results.find((x) => x.sheetId === 's2')!
  assert.deepEqual([desp.sheetRow, desp.cells[0].column, desp.cells[0].exact], [2, 'Producto', true])
  assert.deepEqual(r.sheets.map((s) => [s.sheetName, s.matches]), [['Inventario', 3], ['Despachos', 1]])
  assert.equal(r.results.at(-1)!.score, 2, 'las coincidencias parciales van al final')
})

test('código escaneado con carácter de control y sin resultados', () => {
  assert.equal(searchAllSheets(sheets, 'Z7*').total, 1)
  assert.equal(searchAllSheets(sheets, 'NOEXISTE').total, 0)
  assert.equal(searchAllSheets(sheets, '   ').total, 0)
})
