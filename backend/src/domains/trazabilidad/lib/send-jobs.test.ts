import { test } from 'node:test'
import assert from 'node:assert/strict'
import { captureResponse, createJobStore, LOST_AFTER_MS, type SendJob } from './send-jobs.ts'

test('captureResponse guarda código y cuerpo una sola vez', () => {
  const calls: Array<[number, unknown]> = []
  const res = captureResponse((s, b) => calls.push([s, b]))
  res.status(502).json({ message: 'x' })
  res.json({ otra: 1 })
  assert.deepEqual(calls, [[502, { message: 'x' }]])
  assert.equal(res.headersSent, true)

  const c2: Array<[number, unknown]> = []
  captureResponse((s, b) => c2.push([s, b])).set('Content-Type', 'x').send('{"ok":true}')
  assert.deepEqual(c2, [[200, { ok: true }]])
})

test('trabajo: running → done; solo lo ve su dueño', async () => {
  const store = createJobStore()
  const job = await store.create({ owner: 'ana', companyId: 'c1', kind: '/send-operation' })
  assert.equal((await store.get(job.id, 'ana'))?.state, 'running')
  assert.equal(await store.get(job.id, 'leo'), null, 'otro usuario no lo ve')
  await store.finish(job.id, 200, { sent: 3 })
  const done = await store.get(job.id, 'ana')
  assert.equal(done?.state, 'done')
  assert.deepEqual(done?.result, { sent: 3 })
  await store.finish(job.id, 500, {})
  assert.equal((await store.get(job.id, 'ana'))?.state, 'done', 'no se sobrescribe al terminar')
})

test('trabajo con error HTTP queda en error; uno colgado se da por perdido', async () => {
  let t = Date.parse('2026-12-04T10:00:00Z')
  const store = createJobStore(undefined, () => t)
  const a = await store.create({ owner: 'ana', companyId: 'c1', kind: 'x' })
  await store.finish(a.id, 502, { message: 'WhatsApp no conectado' })
  assert.equal((await store.get(a.id, 'ana'))?.state, 'error')
  const b = await store.create({ owner: 'ana', companyId: 'c1', kind: 'x' })
  t += LOST_AFTER_MS + 1000
  const lost = await store.get(b.id, 'ana')
  assert.equal(lost?.state, 'error')
  assert.equal(lost?.httpStatus, 504)
})

test('envío en cola: lo toma el servidor con la sesión y el resultado se ve desde el otro', async () => {
  const db = new Map<string, SendJob>()
  const persist = {
    save: async (j: SendJob) => { db.set(j.id, { ...j }) },
    load: async (id: string) => (db.has(id) ? { ...db.get(id)! } : null),
    claim: async (keys: string[], claimer: string) => {
      for (const j of db.values()) {
        if (j.state === 'queued' && j.relay && keys.includes(j.relay.sessionKey)) { j.state = 'running'; j.claimedBy = claimer; return { ...j } }
      }
      return null
    },
  }
  const secondary = createJobStore(persist)
  const primary = createJobStore(persist)
  const job = await secondary.createQueued({ owner: 'c1::ana', companyId: 'c1', kind: '/send-operation' }, {
    path: '/send-operation', body: { trackingCode: 'OP-1' }, session: { user: 'ana' }, sessionKey: 'c1::ana',
  })
  assert.equal((await secondary.get(job.id, 'c1::ana'))?.state, 'queued')
  assert.equal(await primary.claim(['c2::leo'], 'P'), null, 'otra sesión no lo toma')
  const claimed = await primary.claim(['c1::ana'], 'P')
  assert.equal(claimed?.id, job.id)
  assert.equal(await primary.claim(['c1::ana'], 'P'), null, 'no se toma dos veces')
  await primary.finish(job.id, 200, { photosSent: 5 })
  const seen = await secondary.get(job.id, 'c1::ana')
  assert.equal(seen?.state, 'done', 'el secundario ve el resultado desde la base')
  assert.deepEqual(seen?.result, { photosSent: 5 })
})

test('si no está en memoria se busca en la persistencia (otro servidor)', async () => {
  const db = new Map<string, SendJob>()
  const persist = { save: async (j: SendJob) => { db.set(j.id, j) }, load: async (id: string) => db.get(id) ?? null }
  const a = createJobStore(persist)
  const job = await a.create({ owner: 'ana', companyId: 'c1', kind: 'x' })
  await a.finish(job.id, 200, { ok: true })
  const b = createJobStore(persist) // "otro servidor": memoria vacía
  assert.equal((await b.get(job.id, 'ana'))?.state, 'done')
})
