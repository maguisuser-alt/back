import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Request, Response } from 'express'
import { requireModuleAccess } from './requireModuleAccess.ts'
import { __setKlockUserLoaderForTests, invalidateKlockAccess } from '../../turnos/lib/klock-access.ts'
import { createSession, verifyToken, __resetSessionsForTest } from '../lib/auth.ts'

let users: Record<string, unknown>
beforeEach(() => {
  delete process.env.KLOCK_ACCESS_ENFORCEMENT
  users = {
    den: { role: 'operativo', accessOverrides: { deny: ['trazabilidad'], version: 1, updatedAt: '', updatedByUserId: 'a' } },
    ro: { role: 'operativo', accessOverrides: { levels: { trazabilidad: 'view' }, version: 1, updatedAt: '', updatedByUserId: 'a' } },
    normal: { role: 'operativo' },
  }
  for (const id of Object.keys(users)) invalidateKlockAccess(id)
  __setKlockUserLoaderForTests(async (id) => (users[id] as never) ?? null)
})
afterEach(() => { __setKlockUserLoaderForTests(null); delete process.env.KLOCK_ACCESS_ENFORCEMENT })

async function run(session: Record<string, unknown> | undefined, method = 'GET') {
  let status = 0; let body: any; let nexted = false
  const res = { status(c: number) { status = c; return this }, json(b: unknown) { body = b; return this } } as unknown as Response
  await requireModuleAccess('trazabilidad')({ session, method } as unknown as Request, res, () => { nexted = true })
  return { status, body, nexted }
}
const s = (uid?: string, role = 'operativo') => ({ verified: true, role, companyId: 'c', user: 'x', ...(uid ? { uid } : {}) })

test('denegado → 403 MODULE_DENIED', async () => {
  const r = await run(s('den'))
  assert.equal(r.status, 403); assert.equal(r.body.code, 'MODULE_DENIED'); assert.equal(r.nexted, false)
})
test('solo lectura: GET pasa y POST da READ_ONLY', async () => {
  assert.equal((await run(s('ro'), 'GET')).nexted, true)
  const r = await run(s('ro'), 'POST')
  assert.equal(r.status, 403); assert.equal(r.body.code, 'READ_ONLY')
})
test('usuario sin overrides, sesión sin uid, root y no verificada pasan', async () => {
  assert.equal((await run(s('normal'), 'POST')).nexted, true)
  assert.equal((await run(s(undefined), 'POST')).nexted, true)
  assert.equal((await run(s('den', 'root'), 'POST')).nexted, true)
  assert.equal((await run({ ...s('den'), verified: false }, 'POST')).nexted, true)
  assert.equal((await run(undefined)).nexted, true)
})
test('kill switch y falla abierta dejan pasar', async () => {
  process.env.KLOCK_ACCESS_ENFORCEMENT = 'false'
  assert.equal((await run(s('den'))).nexted, true)
  delete process.env.KLOCK_ACCESS_ENFORCEMENT
  invalidateKlockAccess('den')
  __setKlockUserLoaderForTests(async () => { throw new Error('caído') })
  assert.equal((await run(s('den'))).nexted, true)
})
test('uid y lvl viajan firmados y se rehidratan', () => {
  __resetSessionsForTest()
  const { token } = createSession({ companyId: 'c', user: 'x', role: 'operativo', verified: true, uid: 'u9', lvl: 'view' })
  const r = verifyToken(token)
  assert.equal(r.session?.uid, 'u9'); assert.equal(r.session?.lvl, 'view')
  const { token: t2 } = createSession({ companyId: 'c', user: 'x', role: 'operativo' })
  assert.equal(verifyToken(t2).session?.uid, undefined)
})
