import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { __setKlockUserLoaderForTests, getKlockProductAccess, invalidateKlockAccess, isKlockAccessEnforced } from './klock-access.ts'

let calls = 0
let db: Record<string, unknown> = {}
beforeEach(() => {
  calls = 0
  db = { u1: { role: 'operativo', accessOverrides: { deny: ['trazabilidad'], version: 1, updatedAt: '', updatedByUserId: 'a' } } }
  delete process.env.KLOCK_ACCESS_ENFORCEMENT
  __setKlockUserLoaderForTests(async (id) => { calls++; return (db[id] as never) ?? null })
})
afterEach(() => { __setKlockUserLoaderForTests(null); delete process.env.KLOCK_ACCESS_ENFORCEMENT })

test('devuelve el acceso por módulo y cachea la lectura', async () => {
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: true, allowed: false })
  assert.deepEqual(await getKlockProductAccess('u1', 'academia'), { enforced: false })
  assert.equal(calls, 1)
})

test('invalidateKlockAccess fuerza una lectura nueva', async () => {
  await getKlockProductAccess('u1', 'trazabilidad')
  db.u1 = { role: 'operativo' }
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: true, allowed: false }) // aún en caché
  invalidateKlockAccess('u1')
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: false })
  assert.equal(calls, 2)
})

test('falla abierta si la base falla y usuario inexistente no se exige', async () => {
  __setKlockUserLoaderForTests(async () => { throw new Error('mongo caído') })
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: false })
  __setKlockUserLoaderForTests(async () => null)
  assert.deepEqual(await getKlockProductAccess('nadie', 'trazabilidad'), { enforced: false })
})

test('kill switch KLOCK_ACCESS_ENFORCEMENT=false no exige nada ni lee la base', async () => {
  process.env.KLOCK_ACCESS_ENFORCEMENT = 'false'
  assert.equal(isKlockAccessEnforced(), false)
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: false })
  assert.equal(calls, 0)
})

test('admin y usuarios sin overrides no se exigen', async () => {
  db.a1 = { role: 'admin', accessOverrides: { deny: ['trazabilidad'], version: 1, updatedAt: '', updatedByUserId: 'a' } }
  db.o1 = { role: 'operativo' }
  assert.deepEqual(await getKlockProductAccess('a1', 'trazabilidad'), { enforced: false })
  assert.deepEqual(await getKlockProductAccess('o1', 'trazabilidad'), { enforced: false })
})
