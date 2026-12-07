/** Permisos HTTP reales del endpoint de correo: requireAdmin + adminEmailRouter. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

process.env.ADMIN_TOKEN = 'token-admin-de-prueba-123'
process.env.AUTH_TOKEN_SECRET = 'secreto-de-prueba'
process.env.JWT_SECRET = 'jwt-de-prueba'
process.env.EMAIL_PROVIDER = 'console'
delete process.env.NODE_ENV

const { requireAdmin } = await import('../middleware/requireAdmin.ts')
const { adminEmailRouter } = await import('./admin-email.ts')
const { resetEmailServiceForTests } = await import('../../../core/email/index.ts')

let server: Server
let base = ''
before(async () => {
  resetEmailServiceForTests()
  const app = express()
  app.use(express.json())
  app.use('/api/admin/email', requireAdmin, adminEmailRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/admin/email`
})
after(async () => { resetEmailServiceForTests(); await new Promise((r) => server.close(r)) })

test('sin credenciales o con token incorrecto no hay acceso (401/403)', async () => {
  for (const headers of [{}, { 'x-admin-token': 'otro' }] as Array<Record<string, string>>) {
    const r = await fetch(`${base}/status`, { headers })
    assert.ok(r.status === 401 || r.status === 403, `status ${r.status}`)
    const p = await fetch(`${base}/test`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"to":"a@ejemplo.com"}' })
    assert.ok(p.status === 401 || p.status === 403)
  }
})

test('con ADMIN_TOKEN: status 200 sin secretos y prueba dryRun 200 / 400', async () => {
  const h = { 'x-admin-token': 'token-admin-de-prueba-123', 'content-type': 'application/json' }
  const s = await fetch(`${base}/status`, { headers: h })
  assert.equal(s.status, 200)
  assert.equal(s.headers.get('cache-control'), 'no-store')
  const sb = await s.json() as { provider: string }
  assert.equal(sb.provider, 'console')
  const ok = await fetch(`${base}/test`, { method: 'POST', headers: h, body: JSON.stringify({ to: 'tu-correo@ejemplo.com', dryRun: true }) })
  assert.equal(ok.status, 200)
  assert.equal(((await ok.json()) as { dryRun: boolean }).dryRun, true)
  const bad = await fetch(`${base}/test`, { method: 'POST', headers: h, body: JSON.stringify({ to: 'malo' }) })
  assert.equal(bad.status, 400)
})
