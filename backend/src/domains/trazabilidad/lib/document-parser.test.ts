import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeCsv, parseDocument } from './document-parser.js'

const b64 = (b: Buffer) => b.toString('base64')

test('CSV en UTF-8 sin BOM conserva tildes y eñes', async () => {
  const t = await parseDocument(b64(Buffer.from('Código,Descripción\nA1,Pequeño\n')), 'x.csv', 'text/csv')
  assert.deepEqual(t.headers, ['Código', 'Descripción'])
  assert.equal(t.rows[0][1], 'Pequeño')
})

test('CSV en UTF-8 con BOM y separado por punto y coma', async () => {
  const t = await parseDocument(b64(Buffer.from('﻿Código;Descripción\nA1;Niño\n')), 'x.csv', 'text/csv')
  assert.deepEqual(t.headers, ['Código', 'Descripción'])
  assert.equal(t.rows[0][1], 'Niño')
})

test('CSV de Excel en Windows-1252', async () => {
  const t = await parseDocument(b64(Buffer.from('Código;Descripción\nA1;Pequeño\n', 'latin1')), 'x.csv', 'text/csv')
  assert.deepEqual(t.headers, ['Código', 'Descripción'])
  assert.equal(t.rows[0][1], 'Pequeño')
})

test('decodeCsv quita el BOM', () => {
  assert.equal(decodeCsv(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])), 'A')
})
