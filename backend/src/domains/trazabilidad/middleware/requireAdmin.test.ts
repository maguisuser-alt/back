import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

// Secreto conocido (como hoy en producción: el de desarrollo es público).
process.env.AUTH_TOKEN_SECRET = 'secreto-publico-de-prueba'
process.env.JWT_SECRET = 'jwt-de-prueba'
delete process.env.ADMIN_TOKEN

const { requireAdmin } = await import('./requireAdmin.ts')
const { requireToken, isJwtRoot } = await import('./requireToken.ts')
const { createSession } = await import('../lib/auth.ts')
const { signJwt } = await import('../../../core/jwt.ts')

/** Token de trazabilidad fabricado por un atacante que conoce AUTH_TOKEN_SECRET. */
function forgedTracerToken(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify({ iat: Date.now(), ...payload })).toString('base64url')
  const sig = crypto.createHmac('sha256', process.env.AUTH_TOKEN_SECRET!).update(body).digest('base64url')
  return `${body}.${sig}`
}

function run(mw: typeof requireAdmin, token: string) {
  const req = { headers: { authorization: `Bearer ${token}` }, query: {}, body: {} } as never
  let status = 200
  let passed = false
  const res = { status(c: number) { status = c; return res }, json() { return res } } as never
  mw(req, res, () => { passed = true })
  return { status, passed, req }
}

test('admin: un token de trazabilidad con sid "root-session" fabricado NO pasa', () => {
  const t = forgedTracerToken({ sid: 'root-session', companyId: 'c1', user: 'x', role: 'root', v: 1 })
  const r = run(requireAdmin, t)
  assert.equal(r.passed, false)
  assert.equal(r.status, 401)
  // Tampoco en cualquier otra ruta protegida.
  assert.equal(run(requireToken, t).passed, false)
})

test('admin: una sesión de trazabilidad con rol root (legacy o canje) NO es admin', () => {
  const { token } = createSession({ companyId: 'c1', user: 'ana', role: 'root', verified: true })
  const r = run(requireAdmin, token)
  assert.equal(r.passed, false)
  assert.equal(r.status, 403)
})

test('admin: un JWT root real de turnos SÍ pasa y queda marcado', () => {
  const jwt = signJwt({ userId: 'root', role: 'root' }, 'turnos')
  const r = run(requireAdmin, jwt)
  assert.equal(r.passed, true)
  assert.equal(isJwtRoot(r.req), true)
})

test('admin: un JWT de turnos que no es root NO pasa', () => {
  const jwt = signJwt({ userId: 'u1', companyId: 'c1', role: 'admin' }, 'turnos')
  assert.equal(run(requireAdmin, jwt).passed, false)
})
