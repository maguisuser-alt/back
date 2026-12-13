/** Rutas autenticadas de solicitudes de turno con el almacén en memoria (sin Mongo). */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { Turn } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
delete process.env.TURN_REQUESTS_ENABLED
const { createTurnRequestsRouter } = await import('./turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('../lib/turn-requests-repo.ts')
const lib = await import('../lib/turn-requests.ts')

const NOW = Date.parse('2026-12-12T15:00:00.000Z')
let repo: InstanceType<typeof MemoryTurnRequestRepo>
let kicks = 0

const actors: Record<string, any> = {
  admin1: { id: 'admin1', companyId: 'c1', role: 'admin', nombreCompleto: 'Ana Admin', levels: {}, timezone: 'America/Bogota' },
  sup1: { id: 'sup1', companyId: 'c1', role: 'supervisor', nombreCompleto: 'Sam Super', levels: {}, timezone: 'America/Bogota' },
  op1: { id: 'op1', companyId: 'c1', role: 'operativo', cargo: 'Operario', levels: { 'turnos-fijos': 'view' } },
  opEdit: { id: 'opEdit', companyId: 'c1', role: 'operativo', cargo: 'Operario', levels: { 'turnos-fijos': 'edit' }, timezone: 'America/Bogota' },
  adminC2: { id: 'adminC2', companyId: 'c2', role: 'admin', levels: {} },
}
const workers: Record<string, any> = {
  w1: { id: 'w1', nombreCompleto: 'Carlos Pérez', telefono: '3001234567', correo: 'carlos@ejemplo.com' },
  w2: { id: 'w2', nombreCompleto: 'Luisa', telefono: '', correo: '' },
}

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { const u = req.header('x-test-user'); if (u) req.authUser = { userId: u, companyId: actors[u]?.companyId ?? 'c1', role: actors[u]?.role ?? 'operativo' } as never; next() })
  app.use('/turn-requests', createTurnRequestsRouter({
    repo: new Proxy({}, { get: (_t, k) => (repo as never as Record<string | symbol, (...a: unknown[]) => unknown>)[k].bind(repo) }) as never,
    loadActor: async (id) => actors[id] ?? null,
    getWorker: async (id) => workers[id] ?? null,
    normalizePhone: (r) => (r ? `57${r}` : ''),
    whatsappEnabled: () => true,
    kickDispatch: () => { kicks++ },
    now: () => NOW,
    appPublicUrl: () => 'https://app.klock.co',
  }))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })
beforeEach(() => {
  kicks = 0
  repo = new MemoryTurnRequestRepo()
  const mk = (id: string, over: Partial<Turn> = {}) => repo.add({ id, companyId: 'c1', titulo: 'Bodega Norte', fecha: '2026-12-13', hora: '11:00', horaFin: '19:00', estado: 'asignado', creadoPorUserId: 'sup1', assignedToUserId: 'w1', assignedToUserName: 'Carlos Pérez', locationId: 'l1', locationNombre: 'Bodega Norte', createdAt: '', updatedAt: '', ...over } as Turn)
  mk('t-101'); mk('t-102', { fecha: '2026-12-12', hora: '10:05' }); mk('t-103', { assignedToUserId: 'w2' }); mk('t-other', { companyId: 'c2' })
})

const call = (path: string, init: { method?: string; as?: string; body?: unknown } = {}) => fetch(`${base}${path}`, {
  method: init.method ?? 'GET',
  headers: { 'content-type': 'application/json', ...(init.as === '' ? {} : { 'x-test-user': init.as ?? 'sup1' }) },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
})

test('POST: ejemplo del plan (uno creado y otro TURN_TOO_SOON) y dispara el despacho', async () => {
  const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101', 't-102'], channels: ['whatsapp', 'correo'] } })
  assert.equal(r.status, 200)
  const b = await r.json() as any
  assert.deepEqual(b.summary, { created: 1, deduped: 0, failed: 1 })
  assert.equal(b.results[0].ok, true)
  assert.equal(b.results[0].request.status, 'enviada')
  assert.equal(b.results[0].request.attempt, 1)
  assert.equal(b.results[0].request.sentByUserName, 'Sam Super')
  assert.deepEqual(b.results[0].request.channels, { whatsapp: 'pendiente', correo: 'pendiente' })
  assert.equal(b.results[0].publicUrl, undefined)
  assert.equal(b.results[1].error.code, 'TURN_TOO_SOON')
  assert.equal(b.results[1].error.message, 'El turno empieza en menos de 15 minutos; avisa por teléfono.')
  assert.equal(kicks, 1)
})

test('POST repetido es idempotente: deduped y no vuelve a disparar el despacho', async () => {
  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  const b = await r.json() as any
  assert.deepEqual(b.summary, { created: 0, deduped: 1, failed: 0 })
  assert.equal(kicks, 1)
})

test('POST con enlace devuelve publicUrl y lo marca compartido a mano', async () => {
  const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'], channels: ['enlace'] } })
  const b = await r.json() as any
  assert.match(b.results[0].publicUrl, /^https:\/\/app\.klock\.co\/turno\/[A-Za-z0-9_-]{43}$/)
  assert.equal(b.results[0].request.channels.enlace, true)
  assert.equal(repo.get('t-101').request!.channels.enlace!.sharedManually, true)
})

test('POST: otra empresa → TURN_NOT_FOUND; sin canales → NO_CHANNEL', async () => {
  const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-other', 't-103'] } })
  const b = await r.json() as any
  assert.equal(b.results[0].error.code, 'TURN_NOT_FOUND')
  assert.equal(b.results[1].error.code, 'NO_CHANNEL')
  assert.match(b.results[1].error.message, /Luisa/)
  assert.equal(repo.get('t-other').request, undefined)
  assert.equal(kicks, 0)
})

test('permisos: operativo con view → 403; con edit en turnos → permitido; sin sesión → 401', async () => {
  const no = await call('/turn-requests', { method: 'POST', as: 'op1', body: { turnIds: ['t-101'] } })
  assert.equal(no.status, 403)
  assert.equal(((await no.json()) as any).code, 'FORBIDDEN')
  assert.equal((await call('/turn-requests', { as: 'op1' })).status, 403)
  assert.equal((await call('/turn-requests/t-101/cancel', { method: 'POST', as: 'op1', body: {} })).status, 403)
  assert.equal((await call('/turn-requests', { method: 'POST', as: 'opEdit', body: { turnIds: ['t-101'] } })).status, 200)
  assert.equal((await call('/turn-requests', { as: '' })).status, 401)
  assert.equal((await call('/turn-requests', { method: 'POST', as: 'ghost', body: { turnIds: ['t-101'] } })).status, 403)
})

test('POST: validación del cuerpo (400 INVALID_BODY)', async () => {
  const bad = async (body: unknown) => { const r = await call('/turn-requests', { method: 'POST', body }); return [r.status, ((await r.json()) as any).code] }
  assert.deepEqual(await bad({}), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: [] }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: Array.from({ length: 51 }, (_, i) => `t${i}`) }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: [1, 2] }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: ['t-101'], channels: ['sms'] }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: ['t-101'], expiresAt: 'ayer' }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: ['t-101'], expiresAt: new Date(NOW + 5 * 60_000).toISOString() }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: ['t-101'], message: 'x'.repeat(1001) }), [400, 'INVALID_BODY'])
  assert.deepEqual(await bad({ turnIds: ['t-101'], resend: 'si' }), [400, 'INVALID_BODY'])
  const ok = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101', 't-101'], expiresAt: new Date(NOW + 3_600_000).toISOString(), message: 'Hola {nombre}' } })
  assert.equal(ok.status, 200)
  assert.equal(((await ok.json()) as any).results.length, 1) // sin repetidos
  assert.equal(repo.get('t-101').request!.message, 'Hola {nombre}')
})

test('kill switch: TURN_REQUESTS_ENABLED=false → 503 FEATURE_DISABLED', async () => {
  process.env.TURN_REQUESTS_ENABLED = 'false'
  try {
    const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
    assert.equal(r.status, 503)
    assert.equal(((await r.json()) as any).code, 'FEATURE_DISABLED')
    assert.equal((await call('/turn-requests')).status, 503)
  } finally { delete process.env.TURN_REQUESTS_ENABLED }
})

test('GET tablero: por defecto enviada/rechazada/vencida, contadores y vencimiento perezoso', async () => {
  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  repo.add({ ...repo.get('t-101'), id: 't-200', fecha: '2026-12-14', request: { ...repo.get('t-101').request!, id: 'treq_aaaaaaaaaaaa', status: 'aceptada' } } as Turn)
  repo.add({ ...repo.get('t-101'), id: 't-201', fecha: '2026-12-15', request: { ...repo.get('t-101').request!, id: 'treq_bbbbbbbbbbbb', expiresAt: new Date(NOW - 1000).toISOString() } } as Turn)
  const r = await call('/turn-requests')
  const b = await r.json() as any
  assert.equal(r.status, 200)
  assert.equal(b.serverTime, new Date(NOW).toISOString())
  const byId = Object.fromEntries(b.items.map((i: any) => [i.turnId, i]))
  assert.ok(byId['t-101'] && byId['t-201'])
  assert.equal(byId['t-200'], undefined) // aceptada no está en el filtro por defecto
  assert.equal(byId['t-201'].request.status, 'vencida') // perezoso
  assert.equal(byId['t-201'].request.needsAttention, true)
  assert.equal(byId['t-101'].request.needsAttention, false)
  assert.deepEqual(b.counts, { enviada: 1, aceptada: 0, rechazada: 0, vencida: 1, cancelada: 0 })
  const only = await (await call('/turn-requests?status=aceptada')).json() as any
  assert.deepEqual(only.items.map((i: any) => i.turnId), ['t-200'])
  // sin datos internos
  assert.equal('waTo' in byId['t-101'].request, false)
  assert.equal('events' in byId['t-101'].request, false)
})

test('GET: solo la empresa del usuario aunque pida otra por query; validaciones 400 INVALID_QUERY', async () => {
  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  repo.add({ ...repo.get('t-101'), id: 't-c2', companyId: 'c2' } as Turn)
  const items = ((await (await call('/turn-requests?companyId=c2')).json()) as any).items
  assert.ok(items.every((i: any) => i.turnId !== 't-c2'))
  const code = async (q: string) => { const r = await call(`/turn-requests${q}`); return [r.status, ((await r.json()) as any).code] }
  assert.deepEqual(await code('?status=nada'), [400, 'INVALID_QUERY'])
  assert.deepEqual(await code('?from=hoy'), [400, 'INVALID_QUERY'])
  assert.deepEqual(await code('?from=2026-12-20&to=2026-12-01'), [400, 'INVALID_QUERY'])
  assert.deepEqual(await code('?limit=9999'), [400, 'INVALID_QUERY'])
})

test('cancelar: 200 con la vista, idempotente, 409 si ya respondió y 404 de otra empresa o sin solicitud', async () => {
  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  const r = await call('/turn-requests/t-101/cancel', { method: 'POST', body: { reason: 'Se cambió el plan' } })
  assert.equal(r.status, 200)
  const b = await r.json() as any
  assert.equal(b.request.status, 'cancelada')
  assert.equal(b.request.cancelReason, 'manual')
  assert.equal(repo.tokens.size, 0)
  assert.equal((await call('/turn-requests/t-101/cancel', { method: 'POST', body: {} })).status, 200)

  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'], resend: true } })
  await lib.applyResponse(repo, { requestId: repo.get('t-101').request!.id, decision: 'aceptar', via: 'whatsapp', nowMs: NOW + 1, applyTurnEffects: true })
  const c = await call('/turn-requests/t-101/cancel', { method: 'POST', body: {} })
  assert.equal(c.status, 409)
  assert.equal(((await c.json()) as any).code, 'INVALID_STATE')

  assert.equal((await call('/turn-requests/t-other/cancel', { method: 'POST', body: {} })).status, 404)
  assert.equal((await call('/turn-requests/t-103/cancel', { method: 'POST', body: {} })).status, 404)
  assert.equal((await call('/turn-requests/t-101/cancel', { method: 'POST', as: 'adminC2', body: {} })).status, 404)
  assert.equal((await call('/turn-requests/t-101/cancel', { method: 'POST', body: { reason: 'x'.repeat(201) } })).status, 400)
})

test('reenviar tras cancelar: nueva solicitud con attempt 2', async () => {
  await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'] } })
  await call('/turn-requests/t-101/cancel', { method: 'POST', body: {} })
  const r = await call('/turn-requests', { method: 'POST', body: { turnIds: ['t-101'], resend: true } })
  const b = await r.json() as any
  assert.equal(b.results[0].request.attempt, 2)
  assert.equal(b.results[0].request.status, 'enviada')
})
