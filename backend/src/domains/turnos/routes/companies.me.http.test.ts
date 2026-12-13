/** GET /companies/me y /companies/me/branding con almacén en memoria (sin Mongo). */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { Company, CompanyLogoDoc } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-me'
const { createCompanyMeRouter } = await import('./companies.ts')

const company = (over: Partial<Company> = {}): Company => ({ id: 'c1', nombre: 'Logística', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ['dashboard'] as never, settings: {} as never, ...over })
let companies: Record<string, Company> = {}
let reads = { users: 0, companies: 0, logos: 0 }
const logos: Record<string, CompanyLogoDoc> = {}
const store = {
  getUserCompanyId: async (id: string) => { reads.users++; return ({ u1: 'c1', u2: 'c2', ghost: 'nada' } as Record<string, string>)[id] ?? '' },
  getCompany: async (id: string) => { reads.companies++; return companies[id] ?? null },
  getLogo: async (id: string) => { reads.logos++; return logos[id] ?? null },
}
let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use((req, _res, next) => { const u = req.header('x-test-user'); if (u) req.authUser = { userId: u, companyId: 'x', role: req.header('x-test-role') ?? 'operativo' } as never; next() })
  app.use('/companies', createCompanyMeRouter(store))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })

const get = (path: string, headers: Record<string, string> = {}, user = 'u1') => fetch(`${base}${path}`, { headers: { 'x-test-user': user, ...headers } })

test('GET /me devuelve la empresa con findOne (sin leer toda la base) y se ve la marca si existe', async () => {
  companies = { c1: company({ branding: { primaryColor: '#0E7C66', version: 2, updatedAt: 't', updatedByUserId: 'a' } }), c2: company({ id: 'c2' }) }
  reads = { users: 0, companies: 0, logos: 0 }
  const r = await get('/companies/me')
  assert.equal(r.status, 200)
  const b = await r.json() as any
  assert.equal(b.id, 'c1')
  assert.equal(b.branding.primaryColor, '#0E7C66')
  assert.deepEqual(reads, { users: 1, companies: 1, logos: 0 })
  assert.equal((await get('/companies/me', {}, 'ghost')).status, 404)
})

test('GET /me/branding: empresa sin marca (documento viejo) devuelve el violeta por defecto (null) con ETag', async () => {
  companies = { c1: company(), c2: company({ id: 'c2' }) }
  const r = await get('/companies/me/branding')
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), { companyId: 'c1', primaryColor: null, version: 0, logo: null, updatedAt: null })
  assert.equal(r.headers.get('etag'), '"b0-l0"')
  assert.equal(r.headers.get('cache-control'), 'private, no-cache')
})

test('GET /me/branding: 304 con If-None-Match igual; 200 si cambió; cada usuario ve su empresa', async () => {
  companies = { c1: company({ branding: { primaryColor: '#0E7C66', version: 3, updatedAt: 't', updatedByUserId: 'a' } }), c2: company({ id: 'c2' }) }
  const first = await get('/companies/me/branding')
  assert.equal(first.headers.get('etag'), '"b3-l0"')
  const again = await get('/companies/me/branding', { 'if-none-match': '"b3-l0"' })
  assert.equal(again.status, 304)
  assert.equal(await again.text(), '')
  const changed = await get('/companies/me/branding', { 'if-none-match': '"b2-l0"' })
  assert.equal(changed.status, 200)
  const other = await (await get('/companies/me/branding', {}, 'u2')).json() as any
  assert.equal(other.companyId, 'c2')
  assert.equal(other.primaryColor, null)
  const missing = await get('/companies/me/branding', {}, 'ghost')
  assert.equal(missing.status, 404)
  assert.equal((await missing.json() as any).code, 'COMPANY_NOT_FOUND')
})

test('GET /me/branding incluye el logo como data URL y cambia el ETag con su versión; cualquier rol puede leerlo', async () => {
  companies = { c1: company({ branding: { primaryColor: '#111111', logoVersion: 4, version: 5, updatedAt: 't', updatedByUserId: 'a' } }) }
  logos.c1 = { companyId: 'c1', mime: 'image/jpeg', data: 'QUJD', width: 20, height: 10, version: 4, updatedAt: 't', updatedByUserId: 'a' }
  const r = await get('/companies/me/branding')
  const b = await r.json() as any
  assert.equal(b.logo.dataUrl, 'data:image/jpeg;base64,QUJD')
  assert.equal(r.headers.get('etag'), '"b5-l4"')
})
