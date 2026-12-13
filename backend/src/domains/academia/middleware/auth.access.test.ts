import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Request, Response } from 'express'
import { requireAuth } from './auth.ts'
import { signToken } from '../lib/auth.ts'
import { __setExternalIdLoaderForTests } from '../lib/klock-link-access.ts'
import { __setKlockUserLoaderForTests, invalidateKlockAccess } from '../../turnos/lib/klock-access.ts'

// Sin MONGODB_URI la lectura de "institución activa" falla y el middleware falla abierto.
let klock: Record<string, unknown>
let links: Record<string, string | null>
beforeEach(() => {
  delete process.env.KLOCK_ACCESS_ENFORCEMENT
  klock = {
    kden: { role: 'operativo', accessOverrides: { deny: ['academia'], version: 1, updatedAt: '', updatedByUserId: 'a' } },
    kro: { role: 'operativo', accessOverrides: { levels: { academia: 'view' }, version: 1, updatedAt: '', updatedByUserId: 'a' } },
    kok: { role: 'operativo' },
  }
  links = { den: 'kden', ro: 'kro', ok: 'kok', solo: null }
  for (const k of Object.keys(klock)) invalidateKlockAccess(k)
  __setKlockUserLoaderForTests(async (id) => (klock[id] as never) ?? null)
  __setExternalIdLoaderForTests(async (id) => links[id] ?? null)
})
afterEach(() => { __setKlockUserLoaderForTests(null); __setExternalIdLoaderForTests(null); delete process.env.KLOCK_ACCESS_ENFORCEMENT })

async function run(userId: string, role: string, method = 'GET') {
  const token = signToken({ userId, companyId: 'c1', role } as never)
  let status = 0; let body: any; let nexted = false
  const res = { status(c: number) { status = c; return this }, json(b: unknown) { body = b; return this } } as unknown as Response
  const done = new Promise<void>((resolve) => {
    const orig = res.json.bind(res)
    ;(res as any).json = (b: unknown) => { orig(b); resolve(); return res }
    requireAuth({ headers: { authorization: `Bearer ${token}` }, method } as unknown as Request, res, () => { nexted = true; resolve() })
  })
  await done
  return { status, body, nexted }
}

test('denegado → 403 MODULE_DENIED', async () => {
  const r = await run('den', 'coordinador')
  assert.equal(r.status, 403); assert.equal(r.body.code, 'MODULE_DENIED')
})
test('solo lectura: GET pasa, escritura → READ_ONLY', async () => {
  assert.equal((await run('ro', 'docente', 'GET')).nexted, true)
  const r = await run('ro', 'docente', 'PUT')
  assert.equal(r.status, 403); assert.equal(r.body.code, 'READ_ONLY')
})
test('sin vínculo, sin overrides y root pasan', async () => {
  assert.equal((await run('solo', 'admin', 'POST')).nexted, true)
  assert.equal((await run('ok', 'docente', 'POST')).nexted, true)
  assert.equal((await run('den', 'root', 'POST')).nexted, true)
})
test('kill switch deja pasar', async () => {
  process.env.KLOCK_ACCESS_ENFORCEMENT = 'false'
  assert.equal((await run('den', 'docente')).nexted, true)
})
