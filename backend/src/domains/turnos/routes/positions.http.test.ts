/** Rutas de /positions con almacén en memoria (ADR 0014). */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { Company, ConfigAuditDoc, Position } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-cargos'
delete process.env.MONGODB_URI
const { createPositionsRouter } = await import('./positions.ts')
const { signToken } = await import('../lib/auth.ts')
const { getKlockProductAccess, __setKlockUserLoaderForTests } = await import('../lib/klock-access.ts')

const company: Company = {
  id: 'c1', nombre: 'L', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', settings: {} as never,
  enabledModules: ['dashboard', 'turnos-fijos', 'informes', 'trazabilidad', 'academia'] as never,
}
let positions: Position[]
let audits: ConfigAuditDoc[]
let users: Record<string, { id: string; companyId: string; positionId?: string; nombreCompleto: string }>
const store = {
  getUser: async (id: string) => users[id] ?? null,
  getCompany: async (id: string) => (id === 'c1' ? company : null),
  getPosition: async (c: string, id: string) => positions.find((p) => p.id === id && p.companyId === c) ?? null,
  listPositions: async (c: string) => positions.filter((p) => p.companyId === c),
  create: async (p: Omit<Position, 'id'>) => { const doc = { id: `position-${positions.length + 1}`, ...p } as Position; positions.push(doc); return doc },
  update: async (p: Position) => { positions = positions.map((x) => (x.id === p.id ? p : x)); return p },
  insertAudit: async (d: ConfigAuditDoc) => { audits.push(d) },
}
let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/positions', createPositionsRouter(store as never))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)); __setKlockUserLoaderForTests(null) })
beforeEach(() => {
  positions = [{ id: 'old', companyId: 'c1', nombre: 'Viejo', permissions: ['dashboard'], activa: true, createdAt: '' }]
  audits = []
  users = {
    admin: { id: 'admin', companyId: 'c1', nombreCompleto: 'Ana Admin' },
    sup: { id: 'sup', companyId: 'c1', positionId: 'rh', nombreCompleto: 'RH' },
    op: { id: 'op', companyId: 'c1', nombreCompleto: 'Op' },
  }
  positions.push({ id: 'rh', companyId: 'c1', nombre: 'RH', permissions: ['dashboard', 'crear-cargos'], activa: true, createdAt: '' })
})
const tok = (userId: string, role: string, companyId = 'c1') => signToken({ userId, companyId, role } as never)
const call = (method: string, path: string, token: string, body?: unknown) =>
  fetch(`${base}/positions${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })

test('catálogo: admin lo ve filtrado por enabledModules; quien tiene crear-cargos también; otros 403; sin token 401', async () => {
  const r = await call('GET', '/modules-catalog', tok('admin', 'admin'))
  assert.equal(r.status, 200)
  const j = await r.json() as { modules: Array<{ module: string; label: string; description: string; group: string; defaultLevel: string }>; tipo: string }
  assert.deepEqual(j.modules.map((m) => m.module).sort(), ['academia', 'configuracion', 'crear-cargos', 'crear-ubicaciones', 'dashboard', 'editar-empleados', 'editar-turnos', 'eliminar-empleados', 'eliminar-turnos', 'informes', 'invitar-empleados', 'permisos-ausencias', 'teletrabajo', 'trazabilidad', 'turnos-fijos'])
  assert.deepEqual(Object.keys(j.modules[0]).sort(), ['defaultLevel', 'description', 'group', 'label', 'module'])
  assert.equal((await call('GET', '/modules-catalog', tok('sup', 'operativo'))).status, 200)
  const forbidden = await call('GET', '/modules-catalog', tok('op', 'operativo'))
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json() as { code: string }).code, 'FORBIDDEN')
  assert.equal((await fetch(`${base}/positions/modules-catalog`)).status, 401)
})

test('POST legacy (sin accessExplicit) funciona como siempre, sin campos nuevos', async () => {
  const r = await call('POST', '', tok('admin', 'admin'), { nombre: 'Guarda', permissions: ['dashboard', 'raro'] })
  assert.equal(r.status, 201)
  const p = await r.json() as Position
  assert.deepEqual(p.permissions, ['dashboard', 'raro'])
  assert.equal(p.accessExplicit, undefined)
  assert.equal((await call('POST', '', tok('admin', 'admin'), {})).status, 400)
  assert.equal((await call('POST', '', tok('op', 'operativo'), { nombre: 'x' })).status, 403)
})

test('POST explícito: guarda, marca quién/cuándo y audita en área positions', async () => {
  const r = await call('POST', '', tok('admin', 'admin'), { nombre: 'Bodega', accessExplicit: true, permissions: ['dashboard', 'trazabilidad'], permissionLevels: { trazabilidad: 'view' } })
  assert.equal(r.status, 201)
  const p = await r.json() as Position
  assert.equal(p.accessExplicit, true); assert.equal(p.accessUpdatedBy, 'admin'); assert.ok(p.accessUpdatedAt)
  assert.deepEqual(p.permissionLevels, { trazabilidad: 'view' })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].area, 'positions'); assert.equal(audits[0].actorName, 'Ana Admin')
})

test('POST explícito: 400 con {code,message,details}', async () => {
  const cases: Array<[object, string]> = [
    [{ permissions: ['facturacion'] }, 'MODULE_NOT_ENABLED'],
    [{ permissions: ['nada'] }, 'INVALID_MODULE'],
    [{ permissions: ['dashboard'], permissionLevels: { dashboard: 'root' } }, 'INVALID_LEVEL'],
    [{}, 'PERMISSIONS_REQUIRED'],
    [{ permissions: [] }, 'PERMISSIONS_REQUIRED'],
  ]
  for (const [body, code] of cases) {
    const r = await call('POST', '', tok('admin', 'admin'), { nombre: 'X', accessExplicit: true, ...body })
    assert.equal(r.status, 400, code)
    const j = await r.json() as { code: string; message: string; details: unknown }
    assert.equal(j.code, code); assert.ok(j.message); assert.equal(typeof j.details, 'object')
  }
  assert.equal(positions.length, 2) // nada se creó
  assert.equal(audits.length, 0)
})

test('PATCH: pasar un cargo viejo a explícito, auditar el antes/después y que el acceso cambie de inmediato', async () => {
  const r = await call('PATCH', '/old', tok('admin', 'admin'), { accessExplicit: true, permissions: ['dashboard', 'informes'] })
  assert.equal(r.status, 200)
  const p = await r.json() as Position
  assert.equal(p.accessExplicit, true); assert.deepEqual(p.permissions, ['dashboard', 'informes'])
  assert.equal(audits.length, 1)
  const keys = audits[0].changes.map((c) => c.key)
  assert.ok(keys.some((k) => k.endsWith('.permissions')) && keys.some((k) => k.endsWith('.accessExplicit')))
})

test('PATCH: invalida la caché de acceso al editar el cargo', async () => {
  let cargo: string[] = ['trazabilidad']
  __setKlockUserLoaderForTests(async () => ({ role: 'operativo', positionAccess: { permissions: cargo as never, permissionLevels: {} } }))
  assert.deepEqual(await getKlockProductAccess('uA', 'trazabilidad'), { enforced: true, allowed: true, level: 'edit' })
  cargo = ['dashboard']
  assert.deepEqual(await getKlockProductAccess('uA', 'trazabilidad'), { enforced: true, allowed: true, level: 'edit' }) // caché
  positions[0].accessExplicit = true
  const r = await call('PATCH', '/old', tok('admin', 'admin'), { permissions: ['dashboard', 'informes'] })
  assert.equal(r.status, 200)
  assert.deepEqual(await getKlockProductAccess('uA', 'trazabilidad'), { enforced: true, allowed: false })
})

test('PATCH: cargo explícito valida aunque no se reenvíe accessExplicit; sin cambios no audita; otra empresa 404', async () => {
  positions[0].accessExplicit = true
  const bad = await call('PATCH', '/old', tok('admin', 'admin'), { permissions: ['facturacion'] })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json() as { code: string }).code, 'MODULE_NOT_ENABLED')
  const same = await call('PATCH', '/old', tok('admin', 'admin'), { nombre: 'Renombrado' })
  assert.equal(same.status, 200); assert.equal(audits.length, 0)
  assert.equal((await call('PATCH', '/old', tok('admin', 'admin', 'c2'), { nombre: 'x' })).status, 404)
  assert.equal((await call('PATCH', '/old', tok('op', 'operativo'), { nombre: 'x' })).status, 403)
})

test('PATCH: accessExplicit=false vuelve al comportamiento histórico', async () => {
  positions[0].accessExplicit = true
  const r = await call('PATCH', '/old', tok('admin', 'admin'), { accessExplicit: false })
  assert.equal(r.status, 200)
  assert.equal((await r.json() as Position).accessExplicit, false)
})

test('PATCH: pasar a explícito con permisos ya guardados no habilitados da 400', async () => {
  positions[0].permissions = ['dashboard', 'facturacion'] as never
  const r = await call('PATCH', '/old', tok('admin', 'admin'), { accessExplicit: true })
  assert.equal(r.status, 400)
  assert.equal(positions[0].accessExplicit, undefined)
})
