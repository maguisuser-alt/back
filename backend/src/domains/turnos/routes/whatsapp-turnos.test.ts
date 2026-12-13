import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
process.env.TURN_REQUESTS_ENABLED = 'false' // el despacho real no corre en la prueba
const { whatsappTurnosRouter, canUseTurnOf } = await import('./whatsapp-turnos.ts')
const { getInternalServiceKey } = await import('../../../core/config.ts')

const req = (over: Record<string, unknown>) => ({ headers: {}, ...over }) as never

test('N1: un usuario solo opera turnos de su empresa; root y las llamadas internas, de cualquiera', () => {
  assert.equal(canUseTurnOf(req({ authUser: { role: 'admin', companyId: 'c1' } }), 'c1'), true)
  assert.equal(canUseTurnOf(req({ authUser: { role: 'admin', companyId: 'c1' } }), 'c2'), false)
  assert.equal(canUseTurnOf(req({ authUser: { role: 'operativo', companyId: 'c1' } }), 'c2'), false)
  assert.equal(canUseTurnOf(req({ authUser: { role: 'root', companyId: 'root' } }), 'c2'), true)
  assert.equal(canUseTurnOf(req({}), 'c1'), false)
  assert.equal(canUseTurnOf(req({ headers: { 'x-ommex-internal': getInternalServiceKey() } }), 'c2'), true)
  assert.equal(canUseTurnOf(req({ headers: { 'x-ommex-internal': 'otra-clave' } }), 'c2'), false)
})

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  app.use((r, _res, next) => { if (r.header('x-test-user')) r.authUser = { userId: 'u1', companyId: 'c1', role: 'admin' } as never; next() })
  app.use('/wa', whatsappTurnosRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })

test('dispatch interno: solo con X-Ommex-Internal (un JWT de usuario no basta)', async () => {
  const none = await fetch(`${base}/wa/turn-requests/dispatch`, { method: 'POST' })
  assert.equal(none.status, 403)
  const user = await fetch(`${base}/wa/turn-requests/dispatch`, { method: 'POST', headers: { 'x-test-user': 'u1' } })
  assert.equal(user.status, 403)
  const bad = await fetch(`${base}/wa/turn-requests/dispatch`, { method: 'POST', headers: { 'x-ommex-internal': 'mala' } })
  assert.equal(bad.status, 403)
  const ok = await fetch(`${base}/wa/turn-requests/dispatch`, { method: 'POST', headers: { 'x-ommex-internal': getInternalServiceKey() } })
  assert.equal(ok.status, 202)
  assert.deepEqual(await ok.json(), { queued: 0 })
})

// ── Estado de WhatsApp a nivel empresa (scope=company) ──
const { companyWhatsAppStatus, canReadTurnTemplate } = await import('./whatsapp-turnos.ts')

test('status scope=company: solo admin/supervisor/root/internas; sin datos sensibles', async () => {
  const asRole = async (role: string) => {
    const app = express()
    app.use((r, _res, next) => { r.authUser = { userId: 'u1', companyId: 'c1', role } as never; next() })
    app.use('/wa', whatsappTurnosRouter)
    const srv: Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
    const res = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/wa/status?scope=company`)
    const body = await res.json()
    await new Promise((r) => srv.close(r))
    return { status: res.status, body }
  }
  for (const role of ['operativo', 'docente', 'estudiante']) assert.equal((await asRole(role)).status, 403, role)
  for (const role of ['admin', 'supervisor']) {
    const r = await asRole(role)
    assert.equal(r.status, 200)
    assert.deepEqual(Object.keys(r.body).sort(), ['canSend', 'companySession', 'relay', 'requestsEnabled', 'scope', 'userSession', 'via', 'whatsappEnabled'])
    assert.equal(r.body.scope, 'company')
    assert.equal(r.body.canSend, false) // no hay sesión abierta en la prueba
    assert.equal(r.body.via, null)
  }
  const internal = await fetch(`${base}/wa/status?scope=company&companyId=c1`, { headers: { 'x-ommex-internal': getInternalServiceKey() } })
  assert.equal(internal.status, 200)
})

test('status sin scope conserva la respuesta de siempre', async () => {
  const r = await fetch(`${base}/wa/status`, { headers: { 'x-test-user': 'u1' } })
  const b = await r.json()
  assert.equal(r.status, 200)
  assert.ok('status' in b && !('scope' in b))
})

test('companyWhatsAppStatus: con WhatsApp o solicitudes apagados no saldría', () => {
  const off = companyWhatsAppStatus('c1', 'u1', { requestsEnabled: true, whatsappEnabled: false })
  assert.equal(off.canSend, false); assert.equal(off.via, null)
  const noReq = companyWhatsAppStatus('c1', 'u1', { requestsEnabled: false, whatsappEnabled: true })
  assert.equal(noReq.canSend, false)
})

test('turn-template: operativo sin permisos no lo lee; admin, supervisor, root e internas sí', async () => {
  assert.equal(await canReadTurnTemplate(req({ authUser: { userId: 'u', role: 'admin', companyId: 'c1' } })), true)
  assert.equal(await canReadTurnTemplate(req({ authUser: { userId: 'u', role: 'supervisor', companyId: 'c1' } })), true)
  assert.equal(await canReadTurnTemplate(req({ authUser: { userId: 'u', role: 'root', companyId: 'c1' } })), true)
  assert.equal(await canReadTurnTemplate(req({ headers: { 'x-ommex-internal': getInternalServiceKey() } })), true)
  assert.equal(await canReadTurnTemplate(req({ authUser: { userId: 'u', role: 'operativo', companyId: 'c1' } })), false) // sin Mongo: sin permisos
  assert.equal(await canReadTurnTemplate(req({})), false)
})
