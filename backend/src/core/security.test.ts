import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import jwt from 'jsonwebtoken'
import { getJwtSecret, getRootCredentials, isLegacyTracerSessionEnabled } from './config.js'
import { signJwt, verifyJwt } from './jwt.js'
import { enforceSessionTenant } from '../domains/trazabilidad/middleware/tenant.js'
import { createSession, verifyToken, __resetSessionsForTest } from '../domains/trazabilidad/lib/auth.js'

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const prev: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k] }
  try { fn() } finally {
    for (const k of Object.keys(prev)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k] }
  }
}

describe('config', () => {
  it('JWT_SECRET: en producción sin variable falla con mensaje claro', () => {
    withEnv({ NODE_ENV: 'production', JWT_SECRET: undefined }, () => {
      assert.throws(() => getJwtSecret(), /JWT_SECRET/)
    })
  })
  it('JWT_SECRET: en desarrollo usa un valor de desarrollo; con variable usa la variable', () => {
    withEnv({ NODE_ENV: undefined, JWT_SECRET: undefined }, () => { assert.ok(getJwtSecret().length > 0) })
    withEnv({ NODE_ENV: 'production', JWT_SECRET: 'abc' }, () => { assert.equal(getJwtSecret(), 'abc') })
  })
  it('ROOT_PASSWORD: sin variable el login root queda deshabilitado (sin contraseña por defecto)', () => {
    withEnv({ ROOT_PASSWORD: undefined }, () => { assert.equal(getRootCredentials('test'), null) })
    withEnv({ ROOT_PASSWORD: 'x', ROOT_USERNAME: undefined }, () => {
      assert.deepEqual(getRootCredentials('test'), { username: 'root', password: 'x' })
    })
  })
  it('TRAZABILIDAD_LEGACY_SESSION: true por defecto, false solo si se apaga', () => {
    withEnv({ TRAZABILIDAD_LEGACY_SESSION: undefined }, () => { assert.equal(isLegacyTracerSessionEnabled(), true) })
    withEnv({ TRAZABILIDAD_LEGACY_SESSION: 'false' }, () => { assert.equal(isLegacyTracerSessionEnabled(), false) })
  })
})

describe('JWT con aud por dominio', () => {
  const payload = { userId: 'u1', companyId: 'c1', role: 'admin' }
  it('emite con aud y lo acepta en su dominio', () => {
    const token = signJwt(payload, 'turnos')
    assert.equal((jwt.decode(token) as { aud?: string }).aud, 'turnos')
    assert.equal(verifyJwt<typeof payload>(token, ['turnos']).companyId, 'c1')
  })
  it('rechaza un token de otro dominio', () => {
    const token = signJwt(payload, 'academia')
    assert.throws(() => verifyJwt(token, ['turnos']))
  })
  it('acepta tokens sin aud durante la transición', () => {
    const legacy = jwt.sign(payload, getJwtSecret(), { expiresIn: '8h' })
    assert.equal(verifyJwt<typeof payload>(legacy, ['turnos']).userId, 'u1')
  })
})

type Res = { statusCode: number; body: unknown; status(n: number): Res; json(b: unknown): Res }
function fakeRes(): Res {
  return { statusCode: 200, body: undefined, status(n) { this.statusCode = n; return this }, json(b) { this.body = b; return this } }
}
function run(session: Record<string, unknown> | undefined, body: unknown, query: Record<string, unknown>) {
  const res = fakeRes()
  let nexted = false
  enforceSessionTenant({ session, body, query } as never, res as never, () => { nexted = true })
  return { nexted, status: res.statusCode }
}

describe('tenant desde la sesión (trazabilidad)', () => {
  const verified = { sessionId: 's', companyId: 'c1', user: 'ana', role: 'admin', verified: true }
  it('sesión verificada: rechaza companyId distinto en body o query', () => {
    assert.deepEqual(run(verified, { companyId: 'c2' }, {}), { nexted: false, status: 403 })
    assert.deepEqual(run(verified, {}, { companyId: 'c2' }), { nexted: false, status: 403 })
  })
  it('sesión verificada: deja pasar el mismo companyId o ninguno', () => {
    assert.equal(run(verified, { companyId: 'c1' }, { companyId: 'c1' }).nexted, true)
    assert.equal(run(verified, undefined, {}).nexted, true)
  })
  it('root y sesiones legacy no cambian de comportamiento', () => {
    assert.equal(run({ ...verified, role: 'root' }, { companyId: 'c2' }, {}).nexted, true)
    assert.equal(run({ ...verified, verified: false }, { companyId: 'c2' }, {}).nexted, true)
  })
  it('la marca "verificada" sobrevive a un reinicio (viaja firmada en el token)', () => {
    const { token } = createSession({ companyId: 'c9', user: 'leo', role: 'admin', verified: true })
    __resetSessionsForTest()
    assert.equal(verifyToken(token).session?.verified, true)
    const legacy = createSession({ companyId: 'c9', user: 'leo', role: 'admin' })
    __resetSessionsForTest()
    assert.equal(verifyToken(legacy.token).session?.verified, false)
  })
})

describe('inyección NoSQL en el body (QA-12)', async () => {
  const { findInjection } = await import('./sanitize.js')
  it('detecta operadores y objetos en campos de identidad', () => {
    assert.equal(findInjection({ companyId: { $ne: null } }), 'companyId')
    assert.equal(findInjection({ filtro: { $gt: '' } }), 'filtro')
    assert.equal(findInjection({ $where: '1' }), '$where')
    assert.equal(findInjection({ trackingCode: ['a'] }), 'trackingCode')
  })
  it('no toca datos normales', () => {
    assert.equal(findInjection({ companyId: 'c1', settings: { a: 1, nested: { b: 2 } }, rows: [{ x: 1 }] }), null)
    assert.equal(findInjection(undefined), null)
  })
})
