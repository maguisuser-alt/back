/** R6: PUT /settings/features exige admin en sesiones canjeadas desde Klock (con uid); las legacy siguen igual. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const { settingsRouter } = await import('./settings.ts')

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json())
  // Sesión simulada (lo que deja requireToken): x-sess = JSON de la identidad
  app.use((req, _res, next) => { const s = req.header('x-sess'); if (s) req.session = JSON.parse(s); next() })
  app.use('/settings', settingsRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })

const put = (sess: object) => fetch(`${base}/settings/features`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-sess': JSON.stringify(sess) }, body: JSON.stringify({ companyId: 'c1', sendEmail: true }) })

test('un operativo o supervisor con sesión canjeada (uid) recibe 403 ADMIN_REQUIRED', async () => {
  for (const role of ['operativo', 'supervisor', 'docente', '']) {
    const r = await put({ sessionId: 's', companyId: 'c1', user: 'x', role, verified: true, uid: 'u1' })
    assert.equal(r.status, 403, role)
    assert.equal((await r.json() as any).code, 'ADMIN_REQUIRED')
  }
})

test('admin canjeado y sesiones sin uid (legacy o anteriores) no se bloquean por R6 (fallan después, en la base, sin Mongo)', async () => {
  for (const sess of [
    { sessionId: 's', companyId: 'c1', user: 'x', role: 'admin', verified: true, uid: 'u1' },
    { sessionId: 's', companyId: 'c1', user: 'x', role: 'operativo', verified: true },      // canje anterior al despliegue (sin uid)
    { sessionId: 's', companyId: 'c1', user: 'x', role: 'operativo' },                       // flujo antiguo /auth/session
    { sessionId: 's', companyId: 'c1', user: 'x', role: 'root', verified: true },
  ]) {
    const r = await put(sess)
    assert.notEqual(r.status, 403, JSON.stringify(sess))
  }
})
