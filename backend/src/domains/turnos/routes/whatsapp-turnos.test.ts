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
