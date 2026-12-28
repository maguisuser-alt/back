import { test } from 'node:test'
import assert from 'node:assert/strict'
process.env.JWT_SECRET ??= 'test-secret-0123456789abcdef0123456789'
const m = await import('./login-verification.js')
const { verifyToken } = await import('./auth.js')

const vec = (x: number) => Array.from({ length: 128 }, (_, i) => (i === 0 ? x : 0.01))

test('token de paso: sirve solo para verificar, no como sesión', () => {
  const t = m.signPendingLogin({ userId: 'u1', companyId: 'c1' })
  assert.deepEqual(m.readPendingLogin(t), { userId: 'u1', companyId: 'c1' })
  assert.throws(() => verifyToken(t), 'requireAuth lo rechaza')
  assert.equal(m.readPendingLogin('basura'), null)
})

test('quién debe verificar', () => {
  const on = { settings: { requireLoginVerification: true } } as never
  assert.equal(m.loginVerificationRequired({ role: 'operativo' } as never, on), true)
  assert.equal(m.loginVerificationRequired({ role: 'admin' } as never, on), false, 'el admin no se bloquea')
  assert.equal(m.loginVerificationRequired({ role: 'operativo' } as never, { settings: {} } as never), false)
  assert.equal(m.loginVerificationRequired({ role: 'operativo' } as never, null), false)
})

test('rostro: coincide con el registrado y no con otro', () => {
  const stored = m.storedFaceDescriptors({ faceProfile: { faceDescriptors: [{ descriptor: vec(0.5) }] }, faceDescriptor: vec(0.9) } as never)
  assert.equal(stored.length, 2)
  assert.equal(m.matchFace(stored, vec(0.55)).matched, true)
  assert.equal(m.matchFace(stored, vec(2)).matched, false)
  assert.equal(m.isFaceDescriptor(vec(1)), true)
  assert.equal(m.isFaceDescriptor([1, 2]), false)
  assert.deepEqual(m.loginMethods({ biometric: { credentials: [{}] } } as never), { face: false, biometric: true })
})

test('rostro: bloqueo tras 5 intentos fallidos', () => {
  const now = 1_000_000
  for (let i = 0; i < 4; i++) m.recordFaceFail('ux', now)
  assert.equal(m.faceLocked('ux', now), 0)
  m.recordFaceFail('ux', now)
  assert.ok(m.faceLocked('ux', now) > 0)
  assert.equal(m.faceLocked('ux', now + m.FACE_LOCK_MS + 1), 0)
  m.clearFaceFails('ux')
})
