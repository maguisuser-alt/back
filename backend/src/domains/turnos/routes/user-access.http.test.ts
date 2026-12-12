/** Rutas de permisos por usuario con un almacén en memoria (sin Mongo). */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { AccessAuditDoc, AccessOverrides, Company, User } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba'
const { createUserAccessRouter } = await import('./user-access.ts')

const company: Company = {
  id: 'c1', nombre: 'Logística', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', settings: {} as never,
  enabledModules: ['dashboard', 'turnos-fijos', 'geolocalizacion', 'informes', 'trazabilidad', 'academia'],
}
const mk = (id: string, role: User['role'], extra: Partial<User> = {}): User => ({
  id, companyId: 'c1', nombreCompleto: `Nombre ${id}`, tipoDocumento: 'CC', numeroDocumento: id, correo: `${id}@x.co`, cargo: 'Operario',
  role, activa: true, createdAt: '', ...extra,
} as User)

let users: Record<string, User>
let audits: AccessAuditDoc[]
let casCalls: number
let failCas = false

const store = {
  getUser: async (id: string) => (users[id] ? structuredClone(users[id]) : null),
  getCompany: async (id: string) => (id === 'c1' ? company : null),
  getPosition: async () => null,
  casOverrides: async (id: string, companyId: string, expected: number, next: AccessOverrides | null) => {
    casCalls++
    const u = users[id]
    if (!u || u.companyId !== companyId || failCas) return false
    if ((u.accessOverrides?.version ?? 0) !== expected) return false
    if (next) u.accessOverrides = next; else delete u.accessOverrides
    return true
  },
  insertAudit: async (d: AccessAuditDoc) => { audits.push(d) },
  listAudit: async (c: string, t: string, limit: number) => audits.filter((a) => a.companyId === c && a.targetUserId === t).slice(0, limit),
}

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  // Autenticación simulada: x-test-user = id, x-test-role = rol del token
  app.use((req, _res, next) => {
    const id = req.header('x-test-user')
    if (id) req.authUser = { userId: id, companyId: req.header('x-test-company') ?? 'c1', role: (req.header('x-test-role') ?? 'admin') as never }
    next()
  })
  app.use('/users/:userId/access', createUserAccessRouter(store))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })
beforeEach(() => {
  failCas = false; casCalls = 0; audits = []
  users = {
    admin1: mk('admin1', 'admin'), admin2: mk('admin2', 'admin'),
    sup1: mk('sup1', 'supervisor'), op1: mk('op1', 'operativo'),
    other: { ...mk('other', 'operativo'), companyId: 'c2' },
  }
})

const call = (path: string, init: { method?: string; as?: string; role?: string; company?: string; body?: unknown } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', 'x-test-user': init.as ?? 'admin1', 'x-test-role': init.role ?? 'admin', ...(init.company ? { 'x-test-company': init.company } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })

test('GET devuelve la vista con base, efectivos y productos sin overrides', async () => {
  const r = await call('/users/op1/access')
  assert.equal(r.status, 200)
  const v = await r.json() as any
  assert.equal(v.userId, 'op1')
  assert.equal(v.overrides, null)
  assert.equal(v.editable, true)
  assert.deepEqual(v.enforcedProducts, { trazabilidad: { enforced: false }, academia: { enforced: false } })
  assert.deepEqual(v.effective.allowedModules, v.base.allowedModules)
  assert.ok(v.companyModules.includes('trazabilidad'))
})

test('permisos: no admin 403, otra empresa 404, a uno mismo editable=false', async () => {
  assert.equal((await call('/users/op1/access', { as: 'sup1', role: 'supervisor' })).status, 403)
  assert.equal((await call('/users/op1/access', { as: 'op1', role: 'operativo', method: 'PUT', body: { deny: ['informes'] } })).status, 403)
  assert.equal((await call('/users/other/access')).status, 404)
  assert.equal((await call('/users/nadie/access')).status, 404)
  // un admin de otra empresa no ve a op1
  users.adminX = { ...mk('adminX', 'admin'), companyId: 'c2' }
  assert.equal((await call('/users/op1/access', { as: 'adminX' })).status, 404)
  const self = await (await call('/users/admin1/access')).json() as any
  assert.equal(self.editable, false)
  assert.equal(self.notEditableReason, 'SELF')
  const adm = await (await call('/users/admin2/access')).json() as any
  assert.equal(adm.notEditableReason, 'TARGET_IS_ADMIN')
})

test('PUT quita trazabilidad y deja Horarios en solo lectura (ejemplo del plan)', async () => {
  const r = await call('/users/op1/access', { method: 'PUT', body: { deny: ['trazabilidad'], grant: ['academia'], levels: { academia: 'view' }, expectedVersion: 0 } })
  assert.equal(r.status, 200)
  const v = await r.json() as any
  assert.equal(v.overrides.version, 1)
  assert.equal(v.overrides.updatedByUserId, 'admin1')
  assert.ok(!v.effective.allowedModules.includes('trazabilidad'))
  assert.ok(v.effective.allowedModules.includes('academia'))
  assert.equal(v.effective.permissionLevels.academia, 'view')
  assert.deepEqual(v.enforcedProducts.trazabilidad, { enforced: true, allowed: false, level: 'view' })
  assert.deepEqual(v.enforcedProducts.academia, { enforced: true, allowed: true, level: 'view' })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].action, 'access.update')
  assert.equal(audits[0].before, null)
  assert.equal(audits[0].actorUserId, 'admin1')
  assert.equal('ip' in audits[0], false)
})

test('PUT vacío restablece al cargo (access.clear) y es idempotente', async () => {
  await call('/users/op1/access', { method: 'PUT', body: { deny: ['informes'] } })
  assert.ok(users.op1.accessOverrides)
  const r = await call('/users/op1/access', { method: 'PUT', body: { expectedVersion: 1 } })
  assert.equal(r.status, 200)
  assert.equal(users.op1.accessOverrides, undefined)
  assert.deepEqual(audits.map((a) => a.action), ['access.update', 'access.clear'])
  const n = casCalls
  const again = await call('/users/op1/access', { method: 'PUT', body: {} })
  assert.equal(again.status, 200)
  assert.equal(casCalls, n) // no vuelve a escribir ni a auditar
  assert.equal(audits.length, 2)
})

test('PUT: validación 400 (módulo, nivel, conflicto, expectedVersion)', async () => {
  const code = async (body: unknown) => { const r = await call('/users/op1/access', { method: 'PUT', body }); return [r.status, ((await r.json()) as any).code] }
  assert.deepEqual(await code({ grant: ['nada'] }), [400, 'INVALID_MODULE'])
  assert.deepEqual(await code({ levels: { academia: 'root' } }), [400, 'INVALID_LEVEL'])
  assert.deepEqual(await code({ grant: ['academia'], deny: ['academia'] }), [400, 'GRANT_DENY_CONFLICT'])
  assert.deepEqual(await code({ expectedVersion: 'x' }), [400, 'INVALID_BODY'])
  assert.equal(audits.length, 0)
})

test('PUT: admin destino 409, uno mismo 403, versión desfasada 409', async () => {
  const t = await call('/users/admin2/access', { method: 'PUT', body: { deny: ['informes'] } })
  assert.equal(t.status, 409); assert.equal(((await t.json()) as any).code, 'TARGET_IS_ADMIN')
  const s = await call('/users/admin1/access', { method: 'PUT', body: { deny: ['informes'] } })
  assert.equal(s.status, 403); assert.equal(((await s.json()) as any).code, 'SELF_EDIT')
  await call('/users/op1/access', { method: 'PUT', body: { deny: ['informes'] } })
  const v = await call('/users/op1/access', { method: 'PUT', body: { deny: ['dashboard'], expectedVersion: 0 } })
  assert.equal(v.status, 409); assert.equal(((await v.json()) as any).code, 'VERSION_CONFLICT')
  // carrera: otro admin escribe entre la lectura y la escritura
  failCas = true
  const race = await call('/users/op1/access', { method: 'PUT', body: { deny: ['dashboard'] } })
  assert.equal(race.status, 409); assert.equal(((await race.json()) as any).code, 'VERSION_CONFLICT')
})

test('grant de un módulo que la empresa no tiene se guarda y se marca en ignored', async () => {
  const r = await call('/users/op1/access', { method: 'PUT', body: { grant: ['facturacion'] } })
  const v = await r.json() as any
  assert.equal(r.status, 200)
  assert.deepEqual(v.ignored, ['facturacion'])
  assert.ok(!v.effective.allowedModules.includes('facturacion'))
})

test('GET audit devuelve el historial del usuario', async () => {
  await call('/users/op1/access', { method: 'PUT', body: { deny: ['informes'] } })
  const r = await call('/users/op1/access/audit?limit=5')
  assert.equal(r.status, 200)
  assert.equal(((await r.json()) as any).items.length, 1)
  assert.equal((await call('/users/op1/access/audit', { as: 'sup1', role: 'supervisor' })).status, 403)
})
