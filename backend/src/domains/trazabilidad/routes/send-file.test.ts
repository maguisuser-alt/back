/** POST /whatsapp-web/send-file: validación, permisos, destino, límite por hora, auditoría y errores. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { Server } from 'node:http'
import { createSendFileHandler, type SendFileDeps } from './send-file.ts'
import {
  configuredDestinations, maskDestination, normalizeDestination, reserveSend, resolveDestination, validateFilePayload,
  type SendAuditEntry, type SendAuditStore,
} from '../lib/send-file.ts'

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const xlsxB64 = (n = 200) => Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(n, 1)]).toString('base64')
const okBody = (over: Record<string, unknown> = {}) => ({ base64: xlsxB64(), fileName: 'inventario.xlsx', mimetype: XLSX, ...over })

function memStore() {
  const rows: Array<SendAuditEntry & { id: string }> = []
  const store: SendAuditStore = {
    async reserve(entry, windowStart) {
      const id = String(rows.length + 1)
      rows.push({ ...entry, id })
      const valid = rows.filter((r) => r.userId === entry.userId && r.companyId === entry.companyId && ['pending', 'sent'].includes(r.status) && r.at >= windowStart)
      return { id, count: valid.length, oldestAt: valid[0]?.at ?? null }
    },
    async finish(id, patch) { Object.assign(rows.find((r) => r.id === id)!, patch) },
  }
  return { store, rows }
}

test('validateFilePayload: caso feliz y normalización del nombre', () => {
  const r = validateFilePayload(okBody({ fileName: 'C:\\x\\..\\../inv"entario.xlsx' }))
  assert.equal(r.ok, true)
  if (r.ok) { assert.equal(r.fileName, 'inventario.xlsx'); assert.ok(r.size > 0) }
  assert.equal(validateFilePayload(okBody({ base64: `data:${XLSX};base64,${xlsxB64()}` })).ok, true)
})

test('validateFilePayload: 400 por campos, 415 por tipo/extensión/contenido, 413 por tamaño', () => {
  const code = (b: object) => { const r = validateFilePayload(b as never); return r.ok ? 'OK' : `${r.status}:${r.code}` }
  assert.equal(code(okBody({ base64: '' })), '400:INVALID_BODY')
  assert.equal(code(okBody({ fileName: undefined })), '400:INVALID_BODY')
  assert.equal(code(okBody({ mimetype: 5 })), '400:INVALID_BODY')
  assert.equal(code(okBody({ caption: 5 })), '400:INVALID_BODY')
  assert.equal(code(okBody({ caption: 'x'.repeat(1001) })), '400:INVALID_BODY')
  assert.equal(code(okBody({ base64: '@@@' })), '400:INVALID_BODY')
  assert.equal(code(okBody({ fileName: 'virus.exe', mimetype: 'application/octet-stream' })), '415:UNSUPPORTED_FILE')
  assert.equal(code(okBody({ fileName: 'a.xlsx', mimetype: 'application/pdf' })), '415:UNSUPPORTED_FILE')
  assert.equal(code(okBody({ fileName: 'sin-extension', mimetype: XLSX })), '415:UNSUPPORTED_FILE')
  assert.equal(code(okBody({ base64: Buffer.from('MZ-no-es-zip').toString('base64') })), '415:UNSUPPORTED_FILE')
  assert.equal(code({ base64: Buffer.from('hola').toString('base64'), fileName: 'a.pdf', mimetype: 'application/pdf' }), '415:UNSUPPORTED_FILE')
  assert.equal(code({ base64: Buffer.from('%PDF-1.4 x').toString('base64'), fileName: 'a.pdf', mimetype: 'application/pdf' }), 'OK')
  assert.equal(code({ base64: Buffer.from('a,b\n1,2').toString('base64'), fileName: 'a.csv', mimetype: 'text/csv; charset=utf-8' }), 'OK')
  const big = Buffer.concat([Buffer.from('PK'), Buffer.alloc(10 * 1024 * 1024)]).toString('base64')
  assert.equal(code(okBody({ base64: big })), '413:FILE_TOO_LARGE')
  const justUnder = Buffer.concat([Buffer.from('PK'), Buffer.alloc(10 * 1024 * 1024 - 2)]).toString('base64')
  assert.equal(code(okBody({ base64: justUnder })), 'OK')
})

test('destino: predeterminado, configurados, admin con número libre, no admin rechazado', () => {
  const cfg = ['573001112233', '120363000000000001@g.us']
  assert.deepEqual(resolveDestination(undefined, cfg, false), { ok: true, to: '573001112233' })
  assert.deepEqual(resolveDestination('+57 300 111 2233', cfg, false), { ok: true, to: '573001112233' })
  assert.deepEqual(resolveDestination('120363000000000001@G.US', cfg, false), { ok: true, to: '120363000000000001@g.us' })
  const noAdmin = resolveDestination('573009998877', cfg, false)
  assert.equal(noAdmin.ok, false); if (!noAdmin.ok) { assert.equal(noAdmin.status, 403); assert.equal(noAdmin.code, 'DESTINATION_NOT_ALLOWED') }
  assert.deepEqual(resolveDestination('+57 300 999 8877', cfg, true), { ok: true, to: '573009998877' })
  assert.equal(resolveDestination('abc', cfg, true).ok, false)
  assert.equal(resolveDestination('123', cfg, true).ok, false)
  const none = resolveDestination(undefined, [], true)
  assert.equal(none.ok, false); if (!none.ok) assert.equal(none.code, 'NO_DESTINATION')
  assert.equal(resolveDestination(42, cfg, true).ok, false)
})

test('destinos configurados: formato nuevo, legado y sin duplicados; máscara no revela el número', () => {
  assert.deepEqual(configuredDestinations({ whatsappDestinations: [{ to: ' 5730 ' }, { to: '' }, null], whatsappTo: '5730' }), ['5730'])
  assert.deepEqual(configuredDestinations({ whatsappTo: '57300' }), ['57300'])
  assert.deepEqual(configuredDestinations(null), [])
  assert.equal(maskDestination('573001112233').includes('3001112'), false)
  assert.ok(maskDestination('573001112233').endsWith('233'))
  assert.ok(maskDestination('120363000000000001@g.us').startsWith('grupo'))
  assert.equal(normalizeDestination('573001112233@s.whatsapp.net'), '573001112233')
})

test('límite por hora: el 11.º envío se rechaza con tiempo de espera; la ventana se libera', async () => {
  const { store, rows } = memStore()
  const base = new Date('2026-12-13T10:00:00Z')
  const e = { companyId: 'c', userId: 'u', userName: 'U', role: 'operativo', to: '•••233', fileName: 'a.xlsx', mimetype: XLSX, size: 1 }
  for (let i = 0; i < 10; i++) assert.equal((await reserveSend(store, e, new Date(base.getTime() + i * 1000))).ok, true)
  const r = await reserveSend(store, e, new Date(base.getTime() + 60_000))
  assert.equal(r.ok, false); if (!r.ok) assert.ok(r.retryAfterSec > 3000 && r.retryAfterSec <= 3600)
  assert.equal(rows[10].status, 'rejected')
  assert.equal((await reserveSend(store, { ...e, userId: 'otro' }, base)).ok, true)
  assert.equal((await reserveSend(store, e, new Date(base.getTime() + 3_700_000))).ok, true)
})

// ── Ruta HTTP con dependencias simuladas ──
type Sess = Record<string, unknown>
async function withApp(over: Partial<SendFileDeps>, fn: (call: (sess: Sess | null, body: object) => Promise<Response>, ctx: { sent: any[]; rows: any[] }) => Promise<void>) {
  const { store, rows } = memStore()
  const sent: any[] = []
  const deps: SendFileDeps = {
    store,
    loadSettings: async () => ({ whatsappTo: '573001112233' }),
    featureEnabled: async () => true,
    isConnected: async () => true,
    send: async (a) => { sent.push(a); return { id: 'MSG1', deduped: false } },
    ...over,
  }
  const app = express()
  app.use(express.json({ limit: '60mb' }))
  app.use((req, _res, next) => { const s = req.header('x-sess'); if (s) req.session = JSON.parse(s); next() })
  app.post('/send-file', createSendFileHandler(deps))
  let server!: Server
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    await fn((sess, body) => fetch(`${base}/send-file`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sess ? { 'x-sess': JSON.stringify(sess) } : {}) }, body: JSON.stringify(body) }), { sent, rows })
  } finally { await new Promise((r) => server.close(r)) }
}
const op = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'operativo', verified: true, uid: 'u1' }
const admin = { ...op, role: 'admin' }

test('http: envío feliz al destino por defecto, con auditoría sin contenido', async () => {
  await withApp({}, async (call, ctx) => {
    const r = await call(op, okBody({ caption: 'Inventario' }))
    assert.equal(r.status, 200)
    const j = await r.json() as any
    assert.equal(j.ok, true); assert.equal(j.messageId, 'MSG1'); assert.equal(j.fileName, 'inventario.xlsx')
    assert.ok(!JSON.stringify(j).includes('3001112233'))
    assert.equal(ctx.sent[0].to, '573001112233'); assert.equal(ctx.sent[0].companyId, 'c1'); assert.equal(ctx.sent[0].caption, 'Inventario')
    assert.equal(ctx.sent[0].buffer.subarray(0, 2).toString(), 'PK')
    const a = ctx.rows[0]
    assert.equal(a.status, 'sent'); assert.equal(a.userId, 'u1'); assert.equal(a.userName, 'Ana'); assert.equal(a.fileName, 'inventario.xlsx')
    assert.ok(a.size > 0 && a.at instanceof Date && !JSON.stringify(a).includes('3001112233') && !('base64' in a) && !('buffer' in a))
  })
})

test('http: la empresa sale de la sesión (companyId del body se ignora salvo root)', async () => {
  await withApp({}, async (call, ctx) => {
    assert.equal((await call(op, okBody({ companyId: 'otra' }))).status, 200)
    assert.equal(ctx.sent[0].companyId, 'c1')
    assert.equal((await call({ ...op, role: 'root', companyId: 'root' }, okBody())).status, 400)
    assert.equal((await call({ ...op, role: 'root', companyId: 'root' }, okBody({ companyId: 'c9' }))).status, 200)
    assert.equal(ctx.sent[1].companyId, 'c9')
  })
})

test('http: 401 sin sesión; 400/413/415 de validación', async () => {
  await withApp({}, async (call, ctx) => {
    assert.equal((await call(null, okBody())).status, 401)
    assert.equal((await call(op, okBody({ base64: '' }))).status, 400)
    const t = await call(op, okBody({ fileName: 'a.exe', mimetype: 'application/octet-stream' }))
    assert.equal(t.status, 415); assert.equal((await t.json() as any).code, 'UNSUPPORTED_FILE')
    const big = Buffer.concat([Buffer.from('PK'), Buffer.alloc(11 * 1024 * 1024)]).toString('base64')
    const l = await call(op, okBody({ base64: big }))
    assert.equal(l.status, 413); assert.equal((await l.json() as any).code, 'FILE_TOO_LARGE')
    assert.equal(ctx.sent.length, 0); assert.equal(ctx.rows.length, 0)
  })
})

test('http: 403 FEATURE_DISABLED por whatsappDocument y por dataExport (con details.feature)', async () => {
  for (const off of ['whatsappDocument', 'dataExport']) {
    await withApp({ featureEnabled: async (_r, _c, f) => f !== off }, async (call, ctx) => {
      const r = await call(op, okBody())
      assert.equal(r.status, 403)
      const j = await r.json() as any
      assert.equal(j.code, 'FEATURE_DISABLED'); assert.equal(j.details.feature, off); assert.ok(j.message)
      assert.equal(ctx.sent.length, 0)
    })
  }
})

test('http: destino ajeno 403 para operativo, permitido para admin; configurado siempre', async () => {
  await withApp({}, async (call, ctx) => {
    const r = await call(op, okBody({ to: '573009998877' }))
    assert.equal(r.status, 403); assert.equal((await r.json() as any).code, 'DESTINATION_NOT_ALLOWED')
    assert.equal((await call(op, okBody({ to: '+57 300 111 2233' }))).status, 200)
    assert.equal((await call(admin, okBody({ to: '573009998877' }))).status, 200)
    assert.equal(ctx.sent.length, 2)
  })
  await withApp({ loadSettings: async () => null }, async (call) => {
    const r = await call(op, okBody())
    assert.equal(r.status, 400); assert.equal((await r.json() as any).code, 'NO_DESTINATION')
  })
})

test('http: 409 WHATSAPP_DISCONNECTED sin gastar cupo; 429 al 11.º envío con Retry-After', async () => {
  await withApp({ isConnected: async () => false }, async (call, ctx) => {
    const r = await call(op, okBody())
    assert.equal(r.status, 409); assert.equal((await r.json() as any).code, 'WHATSAPP_DISCONNECTED')
    assert.equal(ctx.rows.length, 0)
  })
  await withApp({}, async (call, ctx) => {
    for (let i = 0; i < 10; i++) assert.equal((await call(op, okBody())).status, 200)
    const r = await call(op, okBody())
    assert.equal(r.status, 429); assert.equal((await r.json() as any).code, 'RATE_LIMITED')
    assert.ok(Number(r.headers.get('retry-after')) > 0)
    assert.equal(ctx.sent.length, 10)
    // otro usuario no se ve afectado
    assert.equal((await call({ ...op, uid: 'u2', user: 'Beto' }, okBody())).status, 200)
  })
})

test('http: fallo de WhatsApp → 502 sin detalles internos y el envío fallido no cuenta para el límite', async () => {
  await withApp({ send: async () => { throw new Error('Connection Closed secreto-interno') } }, async (call, ctx) => {
    const r = await call(op, okBody())
    assert.equal(r.status, 502)
    const j = await r.json() as any
    assert.equal(j.code, 'WHATSAPP_SEND_FAILED'); assert.ok(!JSON.stringify(j).includes('secreto'))
    assert.equal(ctx.rows[0].status, 'failed')
  })
})

test('http: envío repetido (doble clic) se marca deduped y no duplica el mensaje', async () => {
  await withApp({ send: async () => ({ id: 'MSG1', deduped: true }) }, async (call, ctx) => {
    const j = await (await call(op, okBody())).json() as any
    assert.equal(j.deduped, true); assert.equal(ctx.rows[0].status, 'deduped')
  })
})

test('relay: el servidor de respaldo reenvía un archivo de 10 MB al principal (cuerpo y errores íntegros)', async () => {
  const { proxyWhatsAppToPrimary } = await import('../../../whatsapp/relay.ts')
  const { store, rows } = memStore()
  const sent: any[] = []
  const primary = express()
  primary.use(express.json({ limit: '60mb' }))
  primary.use((req, _res, next) => { req.session = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'operativo', uid: 'u1' } as never; next() })
  primary.post('/trazabilidad/api/whatsapp-web/send-file', createSendFileHandler({
    store, loadSettings: async () => ({ whatsappTo: '573001112233' }), featureEnabled: async () => true, isConnected: async () => true,
    send: async (a) => { sent.push(a); return { id: 'M', deduped: false } },
  }))
  let ps!: Server
  await new Promise<void>((r) => { ps = primary.listen(0, '127.0.0.1', () => r()) })
  const prev = process.env.WHATSAPP_PRIMARY_URL
  process.env.WHATSAPP_PRIMARY_URL = `http://127.0.0.1:${(ps.address() as { port: number }).port}`
  const relay = express()
  relay.use(express.json({ limit: '60mb' }))
  relay.use('/api/whatsapp-web', proxyWhatsAppToPrimary('/trazabilidad/api/whatsapp-web'))
  let rs!: Server
  await new Promise<void>((r) => { rs = relay.listen(0, '127.0.0.1', () => r()) })
  try {
    const url = `http://127.0.0.1:${(rs.address() as { port: number }).port}/api/whatsapp-web/send-file`
    const post = (body: object) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const exactly10MB = Buffer.concat([Buffer.from('PK'), Buffer.alloc(10 * 1024 * 1024 - 2)]).toString('base64')
    const ok = await post(okBody({ base64: exactly10MB }))
    assert.equal(ok.status, 200)
    assert.equal(sent[0].buffer.length, 10 * 1024 * 1024)
    assert.equal(rows[0].size, 10 * 1024 * 1024)
    const tooBig = await post(okBody({ base64: Buffer.concat([Buffer.from('PK'), Buffer.alloc(10 * 1024 * 1024)]).toString('base64') }))
    assert.equal(tooBig.status, 413); assert.equal((await tooBig.json() as any).code, 'FILE_TOO_LARGE')
  } finally {
    if (prev === undefined) delete process.env.WHATSAPP_PRIMARY_URL; else process.env.WHATSAPP_PRIMARY_URL = prev
    await Promise.all([new Promise((r) => ps.close(r)), new Promise((r) => rs.close(r))])
  }
})
