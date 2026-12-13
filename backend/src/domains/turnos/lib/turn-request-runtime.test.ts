import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
process.env.WHATSAPP_PRIMARY_URL = 'https://principal.ejemplo.com'
const { kickPrimaryWhatsApp } = await import('./turn-request-runtime.ts')
const { getInternalServiceKey } = await import('../../../core/config.ts')

test('el respaldo avisa al principal con la cabecera interna y sin esperar respuesta', async () => {
  let called: { url: string; init: RequestInit } | null = null
  const fake = (async (url: string, init: RequestInit) => { called = { url, init }; return new Response('{}', { status: 202 }) }) as unknown as typeof fetch
  kickPrimaryWhatsApp(fake)
  assert.ok(called)
  const c = called as unknown as { url: string; init: RequestInit }
  assert.equal(c.url, 'https://principal.ejemplo.com/turnos/api/whatsapp-turnos/turn-requests/dispatch')
  assert.equal(c.init.method, 'POST')
  assert.equal((c.init.headers as Record<string, string>)['x-ommex-internal'], getInternalServiceKey())
})

test('nunca lanza aunque el principal no responda o fetch falle', async () => {
  assert.doesNotThrow(() => kickPrimaryWhatsApp((async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch))
  assert.doesNotThrow(() => kickPrimaryWhatsApp((() => { throw new Error('sync') }) as unknown as typeof fetch))
  await new Promise((r) => setTimeout(r, 10))
})
