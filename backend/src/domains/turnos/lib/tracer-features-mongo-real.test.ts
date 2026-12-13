/**
 * Funciones de Tracer por cargo (ADR 0015) contra un Mongo real: POST/PATCH /positions, catálogo,
 * GET /trazabilidad/settings/features por usuario y auditoría. Se SALTA sin MONGODB_TEST_URI.
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const SUF = `${process.pid}_${Date.now()}`
let core: typeof import('../../../core/mongo.ts')
let access: typeof import('./klock-access.ts')
let signToken: typeof import('./auth.ts').signToken
let server: Server
let base = ''
let sess: Record<string, unknown> | null = null

before(async () => {
  if (skip) return
  process.env.JWT_SECRET = 'jwt-tracer-cargos'
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = `klock_tf_turnos_${SUF}`
  process.env.MONGODB_DB_TRAZABILIDAD = `klock_tf_traza_${SUF}`
  core = await import('../../../core/mongo.ts')
  access = await import('./klock-access.ts')
  ;({ signToken } = await import('./auth.ts'))
  await (await import('../../trazabilidad/lib/mongodb.ts')).connectToMongo()
  const { positionsRouter } = await import('../routes/positions.ts')
  const { settingsRouter } = await import('../../trazabilidad/routes/settings.ts')
  const app = express()
  app.use(express.json())
  app.use('/turnos/api/positions', positionsRouter)
  app.use((req, _res, next) => { if (sess) req.session = sess as never; next() })
  app.use('/traza/settings', settingsRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  if (skip) return
  await new Promise((r) => server.close(r))
  await (await core.getDb('turnos')).dropDatabase()
  await (await core.getDb('trazabilidad')).dropDatabase()
  await core.closeMongo()
})

const ALL = ['dashboard', 'trazabilidad']
const adminTok = () => signToken({ userId: 'admin1', companyId: 'c1', role: 'admin' } as never)
const api = (path: string, method = 'GET', body?: unknown) =>
  fetch(`${base}/turnos/api/positions${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok()}` }, body: body === undefined ? undefined : JSON.stringify(body) })
const features = async (s: Record<string, unknown> | null) => { sess = s; const r = await fetch(`${base}/traza/settings/features?companyId=c1`); return (await r.json()) as any }
const op = (uid: string, role = 'operativo') => ({ sessionId: 's', companyId: 'c1', user: uid, role, verified: true, uid })

beforeEach(async () => {
  if (skip) return
  const db = await core.getDb('turnos')
  await Promise.all(['companies', 'users', 'positions', 'configAudit'].map((c) => db.collection(c).deleteMany({})))
  await (await core.getDb('trazabilidad')).collection('company_settings').deleteMany({})
  access.__setKlockUserLoaderForTests(null)
  await db.collection('companies').insertOne({ id: 'c1', nombre: 'L', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ALL, settings: {} } as never)
  await db.collection('users').insertMany([
    { id: 'admin1', companyId: 'c1', role: 'admin', nombreCompleto: 'Ana', activa: true },
    { id: 'u1', companyId: 'c1', role: 'operativo', nombreCompleto: 'U1', activa: true },
    { id: 'u2', companyId: 'c1', role: 'operativo', nombreCompleto: 'U2', activa: true },
    { id: 'u3', companyId: 'c1', role: 'operativo', nombreCompleto: 'U3', activa: true },
    { id: 'adm2', companyId: 'c1', role: 'admin', positionId: 'x', nombreCompleto: 'A2', activa: true },
  ] as never)
  // El root permitió el correo (default-off) y el resto por defecto.
  await (await core.getDb('trazabilidad')).collection('company_settings').insertOne({ companyId: 'c1', allowedFeatures: { sendEmail: true, markerEditor: true, sheetsEnabled: false } })
})

test('catálogo y validaciones de POST contra datos reales', { skip }, async () => {
  const cat = (await (await api('/tracer-features-catalog')).json()) as any
  assert.equal(cat.available, true)
  const keys = cat.features.map((f: any) => f.key)
  assert.ok(keys.includes('scannerEnabled') && keys.includes('sendEmail') && !keys.includes('sheetsEnabled'))
  const mc = (await (await api('/modules-catalog')).json()) as any
  assert.equal(mc.tracerFeatures.length, cat.features.length)

  for (const [body, code] of [
    [{ nope: true }, 'INVALID_FEATURE'], [{ mfeA: true }, 'ROOT_ONLY_FEATURE'], [{ sheetsEnabled: true }, 'FEATURE_NOT_ALLOWED'],
  ] as const) {
    const r = await api('', 'POST', { nombre: 'X', permissions: ['trazabilidad'], tracerFeatures: body })
    assert.equal(r.status, 400); assert.equal(((await r.json()) as any).code, code)
  }
})

test('cargo con escáner apagado: solo sus usuarios lo pierden; admin, sin uid y otro cargo ven la empresa', { skip }, async () => {
  const db = await core.getDb('turnos')
  const a = (await (await api('', 'POST', { nombre: 'Sin escáner', permissions: ['dashboard', 'trazabilidad'], tracerFeatures: { scannerEnabled: false, sendEmail: true } })).json()) as any
  const b = (await (await api('', 'POST', { nombre: 'Otro', permissions: ['dashboard', 'trazabilidad'] })).json()) as any
  assert.deepEqual(a.tracerFeatures, { scannerEnabled: false, sendEmail: true })
  assert.ok(!('tracerFeatures' in b))
  await db.collection('users').updateOne({ id: 'u1' }, { $set: { positionId: a.id } })
  await db.collection('users').updateOne({ id: 'u2' }, { $set: { positionId: b.id } })
  await db.collection('users').updateOne({ id: 'adm2' }, { $set: { positionId: a.id } })
  access.invalidateKlockAccess('u1')

  const f1 = await features(op('u1'))
  assert.equal(f1.scannerEnabled, false); assert.equal(f1.sendEmail, true); assert.equal(f1.perUser, true)
  assert.equal(f1.addProduct, true) // no definida en el cargo → empresa
  assert.equal(f1.allowed.scannerEnabled, true)
  assert.equal((await features(op('u2'))).scannerEnabled, true)
  assert.equal((await features(op('u3'))).scannerEnabled, true) // sin cargo
  assert.equal((await features(op('adm2', 'admin'))).scannerEnabled, true)
  assert.equal((await features({ ...op('u1'), uid: undefined })).scannerEnabled, true) // legacy sin uid
  assert.equal((await features(null)).scannerEnabled, true)
  assert.equal((await features(op('u1', 'root'))).scannerEnabled, true)

  // KLOCK_ACCESS_ENFORCEMENT=false → nada
  process.env.KLOCK_ACCESS_ENFORCEMENT = 'false'
  try { assert.equal((await features(op('u1'))).scannerEnabled, true) } finally { delete process.env.KLOCK_ACCESS_ENFORCEMENT }

  // Editar el cargo invalida la caché: el cambio se ve de inmediato
  assert.equal((await api(`/${a.id}`, 'PATCH', { tracerFeatures: { scannerEnabled: true } })).status, 200)
  assert.equal((await features(op('u1'))).scannerEnabled, true)
  // Quitar la configuración (null) → vuelve a la empresa y el campo queda nulo
  assert.equal((await api(`/${a.id}`, 'PATCH', { tracerFeatures: { markerEditor: false } })).status, 200)
  assert.equal((await features(op('u1'))).markerEditor, false)
  assert.equal((await api(`/${a.id}`, 'PATCH', { tracerFeatures: null })).status, 200)
  const f = await features(op('u1'))
  assert.equal(f.markerEditor, true); assert.equal(f.perUser, false)

  const audits = (await db.collection('configAudit').find({ area: 'positions' }).toArray()) as any[]
  const keys = audits.flatMap((x) => x.changes.map((c: any) => c.key))
  assert.ok(keys.some((k: string) => k.endsWith('.tracerFeatures.scannerEnabled')))
})

test('lo que el root no permite nunca es true aunque el cargo lo diga; sin módulo trazabilidad se limpia', { skip }, async () => {
  const db = await core.getDb('turnos')
  const a = (await (await api('', 'POST', { nombre: 'C', permissions: ['dashboard', 'trazabilidad'], tracerFeatures: { sendEmail: true } })).json()) as any
  await db.collection('users').updateOne({ id: 'u1' }, { $set: { positionId: a.id } })
  assert.equal((await features(op('u1'))).sendEmail, true)
  // el root retira sendEmail
  await (await core.getDb('trazabilidad')).collection('company_settings').updateOne({ companyId: 'c1' }, { $set: { 'allowedFeatures.sendEmail': false } })
  assert.equal((await features(op('u1'))).sendEmail, false)
  // Quitar trazabilidad del cargo limpia las funciones
  const p = (await (await api(`/${a.id}`, 'PATCH', { permissions: ['dashboard'] })).json()) as any
  assert.ok(!p.tracerFeatures)
  // POST sin módulo trazabilidad: se ignora
  const c = (await (await api('', 'POST', { nombre: 'D', permissions: ['dashboard'], tracerFeatures: { scannerEnabled: false } })).json()) as any
  assert.ok(!c.tracerFeatures)
})

test('cargo viejo sin tracerFeatures se edita sin escribir el campo', { skip }, async () => {
  const db = await core.getDb('turnos')
  await db.collection('positions').insertOne({ id: 'viejo', companyId: 'c1', nombre: 'V', permissions: ['dashboard', 'trazabilidad'], activa: true, createdAt: '' } as never)
  assert.equal((await api('/viejo', 'PATCH', { nombre: 'V2' })).status, 200)
  assert.ok(!('tracerFeatures' in ((await db.collection('positions').findOne({ id: 'viejo' })) as any)))
})
