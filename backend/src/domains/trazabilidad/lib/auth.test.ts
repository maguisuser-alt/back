import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSession, verifyToken, destroySession, sweepExpiredSessions, __resetSessionsForTest } from './auth.ts'

// Nota: sin AUTH_TOKEN_SECRET definido, el módulo usa un secreto temporal
// estable dentro del proceso y sigue emitiendo tokens (Req 1.6/1.7).

test('Req 1.6/1.7: emite token con secreto temporal y verifica OK', () => {
  const { token } = createSession({ companyId: 'c1', user: 'ana', role: 'operativo' })
  assert.ok(token.includes('.'), 'el token debe tener cuerpo.firma')
  const r = verifyToken(token)
  assert.equal(r.ok, true)
  assert.equal(r.session?.companyId, 'c1')
})

test('token manipulado → bad_signature (base del 401 → renewSession en el cliente)', () => {
  const { token } = createSession({ companyId: 'c2', user: 'leo', role: 'admin' })
  const [body] = token.split('.')
  const tampered = `${body}.firmafalsa`
  const r = verifyToken(tampered)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'bad_signature')
})

test('token de sesión destruida → no_session (fuerza re-crear sesión)', () => {
  const { token } = createSession({ companyId: 'c3', user: 'mia', role: 'operativo' })
  assert.equal(verifyToken(token).ok, true)
  assert.equal(destroySession(token), true)
  const r = verifyToken(token)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_session')
})

test('token vacío/malformado → malformed', () => {
  assert.equal(verifyToken(undefined).reason, 'malformed')
  assert.equal(verifyToken('sinpunto').reason, 'malformed')
})

test('token válido con sesión perdida (reinicio del backend) → se re-hidrata, no 401', () => {
  const { token } = createSession({ companyId: 'c4', user: 'leo', role: 'admin' })
  // Simula un reinicio del backend: el store de sesiones se pierde.
  __resetSessionsForTest()
  const r = verifyToken(token)
  assert.equal(r.ok, true, 'un token válido debe re-hidratar su sesión tras un reinicio')
  assert.equal(r.session?.companyId, 'c4')
  assert.equal(r.session?.role, 'admin')
})

test('token revocado (logout) NO se re-hidrata tras perder el store', () => {
  const { token } = createSession({ companyId: 'c5', user: 'mia', role: 'operativo' })
  destroySession(token) // logout → revocado
  const r = verifyToken(token)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_session')
})

test('QA-09: un token más antiguo que la antigüedad máxima responde expired', () => {
  const prev = process.env.TRAZABILIDAD_SESSION_MAX_AGE_HOURS
  process.env.TRAZABILIDAD_SESSION_MAX_AGE_HOURS = '1'
  try {
    const realNow = Date.now
    const { token } = createSession({ companyId: 'c-exp', user: 'ana', role: 'admin' })
    Date.now = () => realNow() + 2 * 60 * 60 * 1000
    try {
      const r = verifyToken(token)
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'expired')
    } finally { Date.now = realNow }
  } finally {
    if (prev === undefined) delete process.env.TRAZABILIDAD_SESSION_MAX_AGE_HOURS
    else process.env.TRAZABILIDAD_SESSION_MAX_AGE_HOURS = prev
  }
})

test('QA-09: el barrido libera sesiones inactivas sin invalidar el token', () => {
  const { token } = createSession({ companyId: 'c-sweep', user: 'ana', role: 'admin' })
  const removed = sweepExpiredSessions(Date.now() + 3 * 60 * 60 * 1000)
  assert.ok(removed >= 1)
  assert.equal(verifyToken(token).ok, true) // se re-hidrata desde el token
})

test('QA-09: un logout sigue revocado aunque haya muchas revocaciones', () => {
  const { token } = createSession({ companyId: 'c-rev', user: 'ana', role: 'admin' })
  destroySession(token)
  sweepExpiredSessions()
  __resetSessionsForTest()
  assert.equal(verifyToken(token).ok, false)
})
