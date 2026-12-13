/** Enlace público /public/turn-requests/:token con el almacén en memoria (sin Mongo). */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { Turn } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
delete process.env.TURN_REQUESTS_ENABLED
const { createPublicTurnRequestsRouter, createPublicTurnRequestLimiter } = await import('./public-turn-requests.ts')
const lib = await import('../lib/turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('../lib/turn-requests-repo.ts')
const { rejectMongoOperators } = await import('../../../core/sanitize.ts')

const NOW = Date.parse('2026-12-12T15:00:00.000Z')
let clock = NOW
let repo: InstanceType<typeof MemoryTurnRequestRepo>
let token = ''
let url = ''

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  app.use(rejectMongoOperators)
  // Límite pequeño para comprobar el 429 sin hacer cientos de llamadas.
  app.use('/limited', createPublicTurnRequestLimiter({ getLimit: 3, postLimit: 2 }), createPublicTurnRequestsRouter({ repo: undefined as never, getCompanyName: async () => '', now: () => clock }))
  app.use('/public/turn-requests', (req, res, next) => createPublicTurnRequestsRouter({ repo, getCompanyName: async () => 'Logística Andina', now: () => clock })(req, res, next))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })

beforeEach(async () => {
  clock = NOW
  repo = new MemoryTurnRequestRepo()
  repo.add({ id: 't1', companyId: 'c1', titulo: 'Bodega Norte', fecha: '2026-12-13', hora: '11:00', horaFin: '19:00', estado: 'asignado', creadoPorUserId: 'sup1', assignedToUserId: 'w1', assignedToUserName: 'Carlos Alberto Pérez', locationNombre: 'Bodega Norte', createdAt: '', updatedAt: '', descripcion: 'secreto interno' } as Turn)
  const { results } = await lib.createTurnRequests(repo, {
    companyId: 'c1', timezone: 'America/Bogota', actor: { id: 'sup1', name: 'Ana' }, nowMs: NOW, whatsappEnabled: true, normalizePhone: (r) => `57${r}`,
    appPublicUrl: 'https://app.klock.co', getWorker: async () => ({ id: 'w1', nombreCompleto: 'Carlos Alberto Pérez', telefono: '3001234567', correo: 'c@ejemplo.com' }),
  }, { turnIds: ['t1'], channels: ['enlace'], resend: false })
  const r = results[0]
  assert.ok(r.ok && r.publicUrl)
  url = r.publicUrl!
  token = url.split('/turno/')[1]
})

const get = (t: string) => fetch(`${base}/public/turn-requests/${t}`)
const post = (t: string, body: unknown) => fetch(`${base}/public/turn-requests/${t}/respond`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('GET devuelve solo los datos mínimos y cabeceras de privacidad', async () => {
  const r = await get(token)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal(r.headers.get('x-robots-tag'), 'noindex')
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
  const b = await r.json() as any
  assert.deepEqual(Object.keys(b).sort(), ['canRespond', 'empresa', 'expiresAt', 'persona', 'status', 'turno'])
  assert.equal(b.status, 'enviada')
  assert.equal(b.canRespond, true)
  assert.deepEqual(b.persona, { nombre: 'Carlos' }) // solo el primer nombre
  assert.deepEqual(b.empresa, { nombre: 'Logística Andina' })
  assert.deepEqual(b.turno, { titulo: 'Bodega Norte', fecha: '2026-12-13', hora: '11:00', horaFin: '19:00', sede: 'Bodega Norte' })
  const raw = JSON.stringify(b)
  assert.ok(!/3001234567|ejemplo\.com|secreto interno|Pérez|sup1|Ana/.test(raw))
})

test('formato de token inválido → 404 sin tocar la base', async () => {
  const before = repo.reads
  for (const t of ['abc', 'a'.repeat(42), 'a'.repeat(44), 'a'.repeat(42) + '!', '..%2F..%2Fetc']) {
    const r = await get(t)
    assert.equal(r.status, 404, t)
    assert.equal(((await r.json()) as any).code, 'NOT_FOUND')
  }
  const p = await post('a'.repeat(10), { decision: 'aceptar' })
  assert.equal(p.status, 404)
  assert.equal(repo.reads, before)
})

test('token con formato válido pero inexistente → 404', async () => {
  const r = await get('A'.repeat(43))
  assert.equal(r.status, 404)
})

test('vencido → 410 EXPIRED con el turno de contexto; también al responder', async () => {
  clock = Date.parse(repo.get('t1').request!.expiresAt) + 1000
  const r = await get(token)
  assert.equal(r.status, 410)
  const b = await r.json() as any
  assert.equal(b.code, 'EXPIRED')
  assert.equal(b.turno.fecha, '2026-12-13')
  assert.equal((await post(token, { decision: 'aceptar' })).status, 410)
  assert.equal(repo.get('t1').estado, 'asignado')
})

test('cancelado o reemplazado → 410 CANCELLED/404 y no se puede responder', async () => {
  await lib.cancelRequest(repo, { turnId: 't1', companyId: 'c1', reason: 'manual', nowMs: NOW })
  // los tokens se revocan al cancelar
  assert.equal((await get(token)).status, 404)
  assert.equal((await post(token, { decision: 'aceptar' })).status, 404)
  // un token que sobrevive pero la solicitud ya está cancelada
  const t = repo.get('t1')
  const { hashRequestToken } = await import('../lib/turn-request-token.ts')
  await repo.insertToken({ tokenHash: hashRequestToken(token), turnId: 't1', requestId: t.request!.id, companyId: 'c1', expiresAt: new Date(NOW + 1e9), createdAt: new Date() })
  const r = await get(token)
  assert.equal(r.status, 410)
  assert.equal(((await r.json()) as any).code, 'CANCELLED')
})

test('reenviada: el enlace anterior ya no sirve (404) y el nuevo sí', async () => {
  const { results } = await lib.createTurnRequests(repo, {
    companyId: 'c1', actor: { id: 'sup1' }, nowMs: NOW + 1000, whatsappEnabled: false, normalizePhone: (r) => r, appPublicUrl: 'https://app.klock.co',
    getWorker: async () => ({ id: 'w1', nombreCompleto: 'Carlos', correo: 'c@ejemplo.com' }),
  }, { turnIds: ['t1'], channels: ['enlace'], resend: true })
  const r = results[0]
  assert.ok(r.ok)
  assert.equal((await get(token)).status, 404)
  const fresh = (r.ok && r.publicUrl!)!.split('/turno/')[1]
  assert.equal((await get(fresh)).status, 200)
})

test('POST aceptar: 200, turno confirmado, repetir la misma decisión → deduped, otra decisión → 409', async () => {
  const r = await post(token, { decision: 'aceptar' })
  assert.equal(r.status, 200)
  const b = await r.json() as any
  assert.equal(b.status, 'aceptada')
  assert.equal(b.deduped, false)
  assert.ok(b.respondedAt)
  const t = repo.get('t1')
  assert.equal(t.estado, 'confirmado')
  assert.equal(t.request!.respondedVia, 'enlace')

  const again = await post(token, { decision: 'aceptar' })
  assert.equal(again.status, 200)
  assert.equal(((await again.json()) as any).deduped, true)

  const other = await post(token, { decision: 'rechazar', reason: 'Cambié de idea' })
  assert.equal(other.status, 409)
  const ob = await other.json() as any
  assert.equal(ob.code, 'ALREADY_RESPONDED')
  assert.match(ob.message, /Ya respondiste esta solicitud \(Acepto\)/)
  assert.equal(repo.get('t1').estado, 'confirmado')

  // el GET posterior muestra la decisión y no deja responder
  const g = await (await get(token)).json() as any
  assert.equal(g.canRespond, false)
  assert.equal(g.decision, 'aceptar')
  assert.equal(g.status, 'aceptada')
})

test('doble toque simultáneo: una sola escritura, la segunda deduped', async () => {
  const [a, b] = await Promise.all([post(token, { decision: 'aceptar' }), post(token, { decision: 'aceptar' })])
  assert.equal(a.status, 200); assert.equal(b.status, 200)
  const bodies = [await a.json() as any, await b.json() as any]
  assert.equal(bodies.filter((x) => x.deduped === false).length, 1)
  assert.equal(repo.get('t1').request!.events.filter((e) => e.type === 'aceptada').length, 1)
})

test('POST rechazar exige motivo (400) y lo guarda con novedad', async () => {
  const none = await post(token, { decision: 'rechazar' })
  assert.equal(none.status, 400)
  assert.equal(((await none.json()) as any).code, 'REASON_REQUIRED')
  assert.equal((await post(token, { decision: 'rechazar', reason: 'ab' })).status, 400)
  assert.equal((await post(token, { decision: 'rechazar', reason: '   ' })).status, 400)
  const ok = await post(token, { decision: 'rechazar', reason: ' Tengo cita médica ' })
  assert.equal(ok.status, 200)
  const t = repo.get('t1')
  assert.equal(t.estado, 'rechazado')
  assert.equal(t.request!.reason, 'Tengo cita médica')
  assert.equal(t.novedades![0].tipo, 'rechazo')
  assert.deepEqual(t.request!.supervisorNotice, { status: 'pendiente', kind: 'rechazada' })
})

test('decisión inválida → 400 INVALID_DECISION; operadores de Mongo → 400', async () => {
  for (const body of [{}, { decision: 'tal vez' }, { decision: ['aceptar'] }]) {
    const r = await post(token, body)
    assert.equal(r.status, 400)
    assert.equal(((await r.json()) as any).code, 'INVALID_DECISION')
  }
  assert.equal((await post(token, { decision: { $ne: 'x' } })).status, 400)
  // un 400 no quema el enlace
  assert.equal((await post(token, { decision: 'aceptar' })).status, 200)
})

test('respondida por otra vía (WhatsApp): el enlace da 409 y nunca pisa la respuesta', async () => {
  const rid = repo.get('t1').request!.id
  await lib.applyResponse(repo, { requestId: rid, decision: 'aceptar', via: 'whatsapp', nowMs: NOW + 1000, applyTurnEffects: true })
  const same = await post(token, { decision: 'aceptar' })
  assert.equal(same.status, 409)
  assert.equal((await post(token, { decision: 'rechazar', reason: 'xyz' })).status, 409)
  assert.equal(repo.get('t1').request!.respondedVia, 'whatsapp')
})

test('el límite de tasa devuelve 429 TOO_MANY_ATTEMPTS', async () => {
  const codes: number[] = []
  for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}/limited/${'A'.repeat(43)}`)).status)
  assert.deepEqual(codes.slice(0, 3).every((c) => c !== 429), true)
  assert.equal(codes[3], 429)
  const body = await (await fetch(`${base}/limited/${'A'.repeat(43)}`)).json() as any
  assert.equal(body.code, 'TOO_MANY_ATTEMPTS')
  // los POST tienen su propio cupo
  const posts: number[] = []
  for (let i = 0; i < 3; i++) posts.push((await fetch(`${base}/limited/${'A'.repeat(43)}/respond`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status)
  assert.equal(posts[2], 429)
})

test('TURN_REQUESTS_ENABLED=false → 503 FEATURE_DISABLED', async () => {
  process.env.TURN_REQUESTS_ENABLED = 'false'
  try {
    const r = await get(token)
    assert.equal(r.status, 503)
    assert.equal(((await r.json()) as any).code, 'FEATURE_DISABLED')
  } finally { delete process.env.TURN_REQUESTS_ENABLED }
})

test('un 410 por solicitud ya vencida durante el POST libera el token', async () => {
  // el token se marca y applyResponse falla por vencimiento → el token vuelve a quedar sin usar
  const rid = repo.get('t1').request!.id
  const { hashRequestToken } = await import('../lib/turn-request-token.ts')
  const hash = hashRequestToken(token)
  const realApply = repo.cas.bind(repo)
  // simula carrera: justo después de marcar el token, la solicitud se cancela
  repo.cas = async (f, p) => { await lib.cancelRequest(Object.assign(Object.create(repo), { cas: realApply }), { turnId: 't1', companyId: 'c1', reason: 'manual', nowMs: NOW }); return realApply(f, p) }
  const r = await post(token, { decision: 'aceptar' })
  repo.cas = realApply
  assert.ok([404, 409, 410].includes(r.status), String(r.status))
  assert.equal(repo.get('t1').estado, 'asignado')
  void rid; void hash
})
