/**
 * Pruebas contra un Mongo real: índices idempotentes y almacén de permisos por usuario.
 * Se SALTAN si no hay MONGODB_TEST_URI. Usan una base propia que se elimina al terminar.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const DB = `klock_real_${process.pid}`
let core: typeof import('../../../core/mongo.ts')
let mdb: typeof import('./mongodb.ts')

before(async () => {
  if (skip) return
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB
  core = await import('../../../core/mongo.ts')
  mdb = await import('./mongodb.ts')
})
after(async () => {
  if (skip) return
  await (await core.getDb('turnos')).dropDatabase()
  await core.closeMongo()
})

test('ensureTurnosIndexes crea los índices nuevos y es idempotente (dos arranques, también en paralelo)', { skip }, async () => {
  await mdb.ensureTurnosIndexes()
  await Promise.all([mdb.ensureTurnosIndexes(), mdb.ensureTurnosIndexes()])
  const db = await core.getDb('turnos')
  const turns = await db.collection('turns').indexes()
  const byKey = (list: any[], key: string) => list.find((i) => Object.keys(i.key).join('+') === key)
  for (const k of ['request.id', 'companyId+request.status+request.expiresAt', 'request.waTo+request.status', 'request.waMessageId', 'request.status+request.expiresAt', 'request.supervisorNotice.status']) {
    const ix = byKey(turns, k)
    assert.ok(ix, `falta índice ${k}`)
    assert.ok(ix.partialFilterExpression, `${k} debe ser parcial`)
  }
  const tokens = await db.collection('turnRequestTokens').indexes()
  assert.equal(byKey(tokens, 'tokenHash')?.unique, true)
  assert.equal(byKey(tokens, 'expiresAt')?.expireAfterSeconds, 7 * 24 * 3600)
  assert.ok(byKey(tokens, 'requestId'))
  assert.ok(byKey(await db.collection('accessAudit').indexes(), 'companyId+targetUserId+at'))
})

test('el índice parcial no rompe turnos sin solicitud ni request:null', { skip }, async () => {
  const col = await mdb.getTurnsCollection()
  await col.insertMany([{ id: 'a', companyId: 'c' }, { id: 'b', companyId: 'c', request: null }, { id: 'c', companyId: 'c', request: { id: 'treq_1' } }] as never)
  assert.equal(await col.countDocuments({ 'request.id': 'treq_1' }), 1)
})

test('almacén de permisos: casOverrides por versión (concurrente), unset y auditoría', { skip }, async () => {
  const { mongoUserAccessStore: store } = await import('../routes/user-access.ts')
  const users = await mdb.getUsersCollection()
  await users.insertMany([
    { id: 'u1', companyId: 'c1', role: 'operativo', nombreCompleto: 'U1' },
    { id: 'u2', companyId: 'c1', role: 'operativo', nombreCompleto: 'U2', accessOverrides: null }, // el cliente guarda null por undefined
  ] as never)
  const ov = (version: number) => ({ deny: ['trazabilidad'], version, updatedAt: 'x', updatedByUserId: 'a' }) as never
  // dos admins con la misma versión esperada (0): solo uno gana
  const r = await Promise.all([store.casOverrides('u1', 'c1', 0, ov(1)), store.casOverrides('u1', 'c1', 0, ov(1))])
  assert.equal(r.filter(Boolean).length, 1)
  assert.equal(await store.casOverrides('u1', 'c1', 0, ov(1)), false)          // VERSION_CONFLICT
  assert.equal(await store.casOverrides('u1', 'c2', 1, ov(2)), false)          // otra empresa
  assert.equal(await store.casOverrides('u1', 'c1', 1, ov(2)), true)
  assert.equal((await store.getUser('u1'))?.accessOverrides?.version, 2)
  assert.equal(await store.casOverrides('u2', 'c1', 0, ov(1)), true)            // accessOverrides:null cuenta como sin overrides
  assert.equal(await store.casOverrides('u1', 'c1', 2, null), true)             // unset
  assert.equal((await store.getUser('u1'))?.accessOverrides, undefined)
  assert.equal(await store.casOverrides('u1', 'c1', 0, ov(1)), true)
  await store.insertAudit({ id: 'a1', companyId: 'c1', targetUserId: 'u1', at: '2026-12-13T10:00:00Z' } as never)
  await store.insertAudit({ id: 'a2', companyId: 'c1', targetUserId: 'u1', at: '2026-12-13T11:00:00Z' } as never)
  const audit = await store.listAudit('c1', 'u1', 10)
  assert.deepEqual(audit.map((a) => a.id), ['a2', 'a1'])
  assert.equal((audit[0] as any)._id, undefined)
})
