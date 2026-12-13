/**
 * Permisos por cargo (ADR 0014) contra un Mongo real: rutas de cargos con el almacén real, auditoría en
 * configAudit y el lector real de getKlockProductAccess (usuario + cargo), con datos viejos sin los campos nuevos.
 * Se SALTA sin MONGODB_TEST_URI. Usa una base propia que se elimina al terminar.
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const DB_T = `klock_pos_turnos_${process.pid}_${Date.now()}`

let core: typeof import('../../../core/mongo.ts')
let signToken: typeof import('./auth.ts').signToken
let access: typeof import('./klock-access.ts')
let server: Server
let base = ''

before(async () => {
  if (skip) return
  process.env.JWT_SECRET = 'jwt-cargos-real'
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB_T
  core = await import('../../../core/mongo.ts')
  ;({ signToken } = await import('./auth.ts'))
  access = await import('./klock-access.ts')
  const { positionsRouter } = await import('../routes/positions.ts')
  const app = express()
  app.use(express.json())
  app.use('/turnos/api/positions', positionsRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  if (skip) return
  await new Promise((r) => server.close(r))
  await (await core.getDb('turnos')).dropDatabase()
  await core.closeMongo()
})

const ALL = ['dashboard', 'turnos-fijos', 'informes', 'trazabilidad', 'academia']
const adminTok = () => signToken({ userId: 'admin1', companyId: 'c1', role: 'admin' } as never)
const api = (path: string, method = 'GET', body?: unknown, tok = adminTok()) =>
  fetch(`${base}/turnos/api/positions${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) })

beforeEach(async () => {
  if (skip) return
  const db = await core.getDb('turnos')
  await Promise.all(['companies', 'users', 'positions', 'configAudit'].map((c) => db.collection(c).deleteMany({})))
  access.__setKlockUserLoaderForTests(null)
  await db.collection('companies').insertMany([
    { id: 'c1', nombre: 'L', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ALL, settings: {} },
    { id: 'c2', nombre: 'O', nit: '2', correo: 'o@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ['dashboard'], settings: {} },
  ] as never)
  await db.collection('positions').insertOne({ id: 'viejo', companyId: 'c1', nombre: 'Viejo', permissions: ['dashboard', 'turnos-fijos'], activa: true, createdAt: '' } as never)
  await db.collection('users').insertMany([
    { id: 'admin1', companyId: 'c1', role: 'admin', nombreCompleto: 'Ana', activa: true },
    { id: 'opViejo', companyId: 'c1', role: 'operativo', positionId: 'viejo', nombreCompleto: 'V', activa: true },
    { id: 'admin2', companyId: 'c2', role: 'admin', nombreCompleto: 'B', activa: true },
    { id: 'opSinCargo', companyId: 'c1', role: 'operativo', nombreCompleto: 'S', activa: true },
  ] as never)
})

test('cargo viejo (sin accessExplicit) y usuario sin cargo: no se exige nada (igual que hoy)', { skip }, async () => {
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'trazabilidad'), { enforced: false })
  assert.deepEqual(await access.getKlockProductAccess('opSinCargo', 'academia'), { enforced: false })
})

test('crear cargo explícito, asignarlo, y el lector real aplica MODULE_DENIED / view; editar invalida la caché', { skip }, async () => {
  const r = await api('', 'POST', { nombre: 'Bodega', accessExplicit: true, permissions: ['dashboard', 'trazabilidad'], permissionLevels: { trazabilidad: 'view' } })
  assert.equal(r.status, 201)
  const pos = (await r.json()) as any
  const db = await core.getDb('turnos')
  await db.collection('users').updateOne({ id: 'opViejo' }, { $set: { positionId: pos.id } })
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'trazabilidad'), { enforced: true, allowed: true, level: 'view' })
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'academia'), { enforced: true, allowed: false })

  const p = await api(`/${pos.id}`, 'PATCH', { permissions: ['dashboard'] })
  assert.equal(p.status, 200)
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'trazabilidad'), { enforced: true, allowed: false })

  // override del usuario gana
  await db.collection('users').updateOne({ id: 'opViejo' }, { $set: { accessOverrides: { levels: { trazabilidad: 'full' }, version: 1, updatedAt: '', updatedByUserId: 'admin1' } } })
  access.invalidateKlockAccess('opViejo')
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'trazabilidad'), { enforced: true, allowed: true, level: 'full' })

  // cargo de OTRA empresa con el mismo id no aplica
  await db.collection('users').updateOne({ id: 'opViejo' }, { $set: { companyId: 'c2' }, $unset: { accessOverrides: '' } })
  access.invalidateKlockAccess('opViejo')
  assert.deepEqual(await access.getKlockProductAccess('opViejo', 'trazabilidad'), { enforced: false })

  const audits = await db.collection('configAudit').find({ area: 'positions' }).toArray()
  assert.equal(audits.length, 2)
  assert.ok(audits.every((a: any) => a.companyId === 'c1' && a.actorName === 'Ana'))
})

test('un documento viejo se edita sin que aparezcan nulls: los campos nuevos no se escriben si no se usan', { skip }, async () => {
  const r = await api('/viejo', 'PATCH', { nombre: 'Viejo 2' })
  assert.equal(r.status, 200)
  const doc = (await (await core.getDb('turnos')).collection('positions').findOne({ id: 'viejo' })) as any
  assert.equal(doc.nombre, 'Viejo 2')
  assert.ok(!('accessExplicit' in doc) && !('accessUpdatedAt' in doc))
  assert.equal(await (await core.getDb('turnos')).collection('configAudit').countDocuments({}), 0)
})

test('catálogo con empresa real: filtra por enabledModules; otra empresa no ve los de la primera', { skip }, async () => {
  const j = (await (await api('/modules-catalog')).json()) as any
  assert.deepEqual(j.modules.map((m: any) => m.module).sort(), ['academia', 'configuracion', 'crear-cargos', 'crear-ubicaciones', 'dashboard', 'editar-empleados', 'editar-turnos', 'eliminar-empleados', 'eliminar-turnos', 'informes', 'invitar-empleados', 'permisos-ausencias', 'teletrabajo', 'trazabilidad', 'turnos-fijos'])
  const r2 = await api('/modules-catalog', 'GET', undefined, signToken({ userId: 'admin2', companyId: 'c2', role: 'admin' } as never))
  assert.deepEqual(((await r2.json()) as any).modules.map((m: any) => m.module).sort(), ['configuracion', 'crear-cargos', 'crear-ubicaciones', 'dashboard', 'editar-empleados', 'editar-turnos', 'eliminar-empleados', 'eliminar-turnos', 'invitar-empleados', 'permisos-ausencias', 'teletrabajo'])
})
