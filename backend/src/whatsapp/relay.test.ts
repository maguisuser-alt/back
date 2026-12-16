import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isWhatsAppRelay, primaryBaseUrl, proxyWhatsAppToPrimary, RELAYED_HEADER } from './relay.js'

const backup = { WHATSAPP_ROLE: 'relay', RENDER_EXTERNAL_URL: 'https://ommex-backend-2ea0.onrender.com' }

test('relay: solo con WHATSAPP_ROLE=relay y nunca en el propio principal', () => {
  assert.equal(isWhatsAppRelay({}), false)
  assert.equal(isWhatsAppRelay({ RENDER_EXTERNAL_URL: backup.RENDER_EXTERNAL_URL }), false)
  assert.equal(isWhatsAppRelay(backup), true)
  // La variable puesta por error en el principal no lo deja sin WhatsApp.
  assert.equal(isWhatsAppRelay({ WHATSAPP_ROLE: 'relay', RENDER_EXTERNAL_URL: 'https://ommex-backend.onrender.com' }), false)
  assert.equal(primaryBaseUrl({}), 'https://ommex-backend.onrender.com')
  assert.equal(primaryBaseUrl({ WHATSAPP_PRIMARY_URL: 'https://wa.ejemplo.com/' }), 'https://wa.ejemplo.com')
})

function fakeRes() {
  const r: any = { statusCode: 200, headers: {} as Record<string, string>, body: undefined as unknown }
  r.status = (c: number) => { r.statusCode = c; return r }
  r.setHeader = (k: string, v: string) => { r.headers[k.toLowerCase()] = v }
  r.send = (b: unknown) => { r.body = b; return r }
  r.json = (b: unknown) => { r.body = b; return r }
  return r
}

test('relay: reenvía método, ruta, query, cuerpo y token al principal', async () => {
  let seen: { url: string; init: RequestInit } | null = null
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen = { url, init }
    return new Response(JSON.stringify({ jobId: 'j1' }), { status: 202, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const mw = proxyWhatsAppToPrimary('/trazabilidad/api/whatsapp-web', { fetchImpl })
  const req: any = { method: 'POST', url: '/send-images?x=1', path: '/send-images', headers: { authorization: 'Bearer t', cookie: 'no' }, body: { async: true, to: '57300' } }
  const res = fakeRes()
  await mw(req, res, () => {})
  assert.ok(seen)
  assert.equal(seen!.url, 'https://ommex-backend.onrender.com/trazabilidad/api/whatsapp-web/send-images?x=1')
  const h = seen!.init.headers as Record<string, string>
  assert.equal(h.authorization, 'Bearer t')
  assert.equal(h[RELAYED_HEADER], '1')
  assert.equal(h.cookie, undefined)
  assert.deepEqual(JSON.parse(String(seen!.init.body)), { async: true, to: '57300' })
  assert.equal(res.statusCode, 202)
  assert.deepEqual(JSON.parse(Buffer.from(res.body).toString()), { jobId: 'j1' })
})

test('relay: principal sin respuesta → 503 claro; petición ya reenviada → 508 (sin bucle)', async () => {
  const failing = (async () => { throw new Error('timeout') }) as unknown as typeof fetch
  const mw = proxyWhatsAppToPrimary('/turnos/api/whatsapp-turnos', { fetchImpl: failing })
  const res = fakeRes()
  await mw({ method: 'GET', url: '/status', path: '/status', headers: {} } as any, res, () => {})
  assert.equal(res.statusCode, 503)
  const loop = fakeRes()
  await mw({ method: 'GET', url: '/status', path: '/status', headers: { [RELAYED_HEADER]: '1' } } as any, loop, () => {})
  assert.equal(loop.statusCode, 508)
})

test('failover auto: reenvía con el principal vivo, atiende local tras 3 fallos y vuelve tras 2 aciertos', async () => {
  const { __resetFailoverForTests, recordPrimaryHealth, onWhatsAppRelayChange, whatsAppRole, whatsAppFailoverStatus } = await import('./relay.js')
  __resetFailoverForTests()
  const auto = { WHATSAPP_ROLE: 'auto', RENDER_EXTERNAL_URL: 'https://ommex-backend-2ea0.onrender.com' }
  assert.equal(whatsAppRole(auto), 'auto')
  assert.equal(whatsAppRole({}), 'local')
  assert.equal(isWhatsAppRelay(auto), true)
  const changes: boolean[] = []
  onWhatsAppRelayChange((relay) => changes.push(relay))
  recordPrimaryHealth(false); recordPrimaryHealth(false)
  assert.equal(isWhatsAppRelay(auto), true, 'dos fallos no bastan (un arranque en frío no conmuta)')
  recordPrimaryHealth(true); recordPrimaryHealth(false); recordPrimaryHealth(false)
  assert.equal(isWhatsAppRelay(auto), true, 'un acierto reinicia la cuenta')
  recordPrimaryHealth(false)
  assert.equal(isWhatsAppRelay(auto), false)
  assert.equal(whatsAppFailoverStatus(auto).mode, 'local')
  // relay fijo y el propio principal no dependen de la salud.
  assert.equal(isWhatsAppRelay(backup), true)
  assert.equal(isWhatsAppRelay({ WHATSAPP_ROLE: 'auto', RENDER_EXTERNAL_URL: 'https://ommex-backend.onrender.com' }), false)
  recordPrimaryHealth(true)
  assert.equal(isWhatsAppRelay(auto), false)
  recordPrimaryHealth(true)
  assert.equal(isWhatsAppRelay(auto), true)
  assert.deepEqual(changes, [false, true])
  __resetFailoverForTests()
})

test('failover: salud del principal solo cuenta con 200 y status ok', async () => {
  const { checkPrimaryHealth } = await import('./relay.js')
  const ok = (async () => new Response('{"status":"ok"}', { status: 200 })) as unknown as typeof fetch
  const suspended = (async () => new Response('Service Suspended', { status: 503 })) as unknown as typeof fetch
  const html = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch
  const down = (async () => { throw new Error('timeout') }) as unknown as typeof fetch
  assert.equal(await checkPrimaryHealth(ok), true)
  assert.equal(await checkPrimaryHealth(suspended), false)
  assert.equal(await checkPrimaryHealth(html), false)
  assert.equal(await checkPrimaryHealth(down), false)
})
