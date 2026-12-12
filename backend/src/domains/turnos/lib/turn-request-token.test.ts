import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
const t = await import('./turn-request-token.ts')

test('el token tiene 43 caracteres base64url y es determinista por (rid, intento)', () => {
  const a = t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1)
  assert.match(a, t.TOKEN_REGEX)
  assert.equal(a.length, 43)
  assert.equal(a, t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1))
})

test('los tokens cambian entre intentos y entre solicitudes', () => {
  const a = t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1)
  assert.notEqual(a, t.deriveRequestToken('treq_8fK2pQ0xLmZa', 2))
  assert.notEqual(a, t.deriveRequestToken('treq_8fK2pQ0xLmZb', 1))
})

test('el hash guardado no coincide con el token y es sha256 hex', () => {
  const token = t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1)
  const h = t.hashRequestToken(token)
  assert.notEqual(h, token)
  assert.match(h, /^[0-9a-f]{64}$/)
  assert.equal(h, t.hashRequestToken(token))
})

test('cambiar JWT_SECRET invalida los tokens', async () => {
  const before = t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1)
  process.env.JWT_SECRET = 'otro-secreto'
  assert.notEqual(before, t.deriveRequestToken('treq_8fK2pQ0xLmZa', 1))
  process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
})

test('formato: solo 43 caracteres válidos', () => {
  assert.equal(t.isValidTokenFormat('a'.repeat(43)), true)
  assert.equal(t.isValidTokenFormat('a'.repeat(42)), false)
  assert.equal(t.isValidTokenFormat('a'.repeat(44)), false)
  assert.equal(t.isValidTokenFormat('a'.repeat(42) + '$'), false)
  assert.equal(t.isValidTokenFormat({ $ne: 1 }), false)
  assert.equal(t.isValidTokenFormat(undefined), false)
})

test('generateRequestId: formato treq_ + 12 base62 y sin repetidos', () => {
  const ids = new Set(Array.from({ length: 500 }, () => t.generateRequestId()))
  assert.equal(ids.size, 500)
  for (const id of ids) assert.match(id, t.REQUEST_ID_REGEX)
})

test('buildPublicUrl usa APP_PUBLIC_URL y devuelve null si falta', () => {
  assert.equal(t.buildPublicUrl('tok', { APP_PUBLIC_URL: 'https://app.klock.co/' }), 'https://app.klock.co/turno/tok')
  assert.equal(t.buildPublicUrl('tok', {}), null)
  assert.equal(t.buildPublicUrl('tok', { APP_PUBLIC_URL: 'javascript:x' }), null)
})
