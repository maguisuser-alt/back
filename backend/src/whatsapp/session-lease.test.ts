import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLeaseClient, decideAcquire, LEASE_TTL_MS, memoryLeaseStore, outranks, type LeaseIdentity } from './session-lease.ts'

const id = (over: Partial<LeaseIdentity>): LeaseIdentity => ({ id: 'x', host: 'h', preferred: false, startedAt: 1, ...over })
const primary = id({ id: 'P', host: 'ommex-backend.onrender.com', preferred: true })
const secondary = id({ id: 'S', host: 'ommex-backend-2ea0.onrender.com' })

test('solo un servidor obtiene el permiso; el otro queda esperando', async () => {
  let t = 1000
  const store = memoryLeaseStore()
  const a = createLeaseClient(store, secondary, () => t)
  const b = createLeaseClient(store, id({ id: 'S2', host: 'otra' }), () => t)
  assert.equal((await a.acquire('k')).ok, true)
  const r = await b.acquire('k')
  assert.equal(r.ok, false)
  assert.equal(r.holder?.owner, 'S')
  assert.equal((await a.acquire('k')).ok, true, 'el dueño lo vuelve a tomar')
  // El dueño muere: el permiso vence y el otro lo toma.
  t += LEASE_TTL_MS + 1
  assert.equal((await b.acquire('k')).ok, true)
  assert.equal(await a.renew('k', false), 'lost')
})

test('el principal pide el permiso; el secundario lo suelta solo cuando no envía', async () => {
  let t = 1000
  const store = memoryLeaseStore()
  const s = createLeaseClient(store, secondary, () => t)
  const p = createLeaseClient(store, primary, () => t)
  assert.ok((await s.acquire('k')).ok)
  const r = await p.acquire('k')
  assert.equal(r.ok, false)
  assert.equal(r.handoffRequested, true)
  assert.equal(await s.renew('k', true), 'ok', 'ocupado enviando: no suelta')
  assert.equal(await s.renew('k', false), 'yield')
  await s.release('k')
  assert.ok((await p.acquire('k')).ok)
  assert.equal(await p.renew('k', false), 'ok')
})

test('despliegue: la instancia nueva del mismo servicio pide el permiso a la vieja', () => {
  const old = { host: 'h', preferred: true, startedAt: 1 }
  assert.ok(outranks(id({ host: 'h', preferred: true, startedAt: 2 }), old))
  assert.ok(!outranks(id({ host: 'h', preferred: true, startedAt: 0 }), old))
  assert.ok(!outranks(secondary, { host: 'ommex-backend.onrender.com', preferred: true, startedAt: 1 }))
  assert.equal(decideAcquire(null, secondary, 0), 'insert')
})

test('si la base falla NO se conecta (evita dos conexiones a la vez), pero se conserva la ya abierta', async () => {
  const broken = memoryLeaseStore()
  broken.find = async () => { throw new Error('mongo caído') }
  const c = createLeaseClient(broken, secondary)
  const r = await c.acquire('k')
  assert.equal(r.ok, false)
  assert.equal(r.unavailable, true)
  assert.equal(await c.renew('k', false), 'ok')
  assert.equal(await c.heldElsewhere('k'), null)
})
