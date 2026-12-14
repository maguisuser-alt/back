import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCoords, parseRadius } from './location-coords.ts'

test('parseCoords: números o textos válidos, redondeados a 7 decimales', () => {
  assert.deepEqual(parseCoords(10.9878123456, -74.7889), { latitud: '10.9878123', longitud: '-74.7889' })
  assert.deepEqual(parseCoords('6,2442', '-75.5812'), { latitud: '6.2442', longitud: '-75.5812' })
})

test('parseCoords: ausentes → undefined (se usa el enlace de Maps)', () => {
  assert.equal(parseCoords(undefined, undefined), undefined)
  assert.equal(parseCoords('', null), undefined)
})

test('parseCoords: inválidas → null', () => {
  assert.equal(parseCoords(91, 0), null)
  assert.equal(parseCoords(10, 181), null)
  assert.equal(parseCoords('abc', 3), null)
  assert.equal(parseCoords(10, undefined), null)
  assert.equal(parseCoords(0, 0), null)
})

test('parseRadius: 10–5000 m, vacío usa el valor por defecto', () => {
  assert.equal(parseRadius('80'), '80')
  assert.equal(parseRadius(120.4), '120')
  assert.equal(parseRadius(''), undefined)
  assert.equal(parseRadius(5), null)
  assert.equal(parseRadius(9000), null)
})
