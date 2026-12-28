/** POST /sheets/send-email: validación, permisos, límite por hora y contenido del correo. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { createSheetEmailHandler, MAX_EMAILS_PER_HOUR, type SheetEmailDeps } from './sheet-email.ts'

const XLSX = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(60, 1)]).toString('base64')
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const okBody = { base64: XLSX, fileName: 'Inventario_filtrados_2026-12-28.xlsx', mimetype: MIME, to: 'a@x.co, b@y.co', sheetName: 'Inventario', modeLabel: 'Filtrados', rowCount: 7, filters: ['Bodega: norte', 'Estado: pendientes'] }

async function withApp(deps: SheetEmailDeps, fn: (call: (sess: unknown, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<void>) {
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.use((req, _res, next) => { const h = req.headers['x-sess']; if (h) (req as unknown as { session: unknown }).session = JSON.parse(String(h)); next() })
  app.post('/send-email', createSheetEmailHandler(deps))
  const server = app.listen(0)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await fn(async (sess, body) => {
      const r = await fetch(`${base}/send-email`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sess ? { 'x-sess': JSON.stringify(sess) } : {}) }, body: JSON.stringify(body) })
      return { status: r.status, body: await r.json() as Record<string, unknown> }
    })
  } finally { server.close() }
}

const user = { companyId: 'co1', role: 'operador', uid: 'u1', user: 'Ana Pérez' }
const okSend = () => {
  const sent: Array<Record<string, unknown>> = []
  return { sent, send: async (m: Record<string, unknown>) => { sent.push(m); return { ok: true, provider: 'console', attempts: 1, durationMs: 1, fallbackUsed: false } as never } }
}

test('envía la tabla filtrada como adjunto, con los filtros en el correo', async () => {
  const { sent, send } = okSend()
  const logs: string[] = []
  await withApp({ featureEnabled: async () => true, send: send as never, log: (_c, d) => { logs.push(d) } }, async (call) => {
    const r = await call(user, okBody)
    assert.equal(r.status, 200)
    assert.equal(r.body.to, 'a@x.co,b@y.co')
    const m = sent[0] as { to: string[]; subject: string; html: string; text: string; attachments: Array<{ filename: string; content: Buffer }> ; category: string }
    assert.deepEqual(m.to, ['a@x.co', 'b@y.co'])
    assert.equal(m.category, 'tracer.table-export')
    assert.match(m.subject, /Inventario \(filtrados\) · 7 fila/)
    assert.match(m.html, /Bodega: norte/)
    assert.match(m.text, /- Estado: pendientes/)
    assert.match(m.text, /Enviado por Ana Pérez/)
    assert.equal(m.attachments[0].filename, 'Inventario_filtrados_2026-12-28.xlsx')
    assert.ok(Buffer.from(m.attachments[0].content).subarray(0, 2).toString() === 'PK')
    assert.equal(logs.length, 1)
  })
})

test('valida sesión, archivo, correos y que el HTML no inyecte nada', async () => {
  const { sent, send } = okSend()
  await withApp({ featureEnabled: async () => true, send: send as never }, async (call) => {
    assert.equal((await call(null, okBody)).status, 401)
    assert.equal((await call(user, { ...okBody, to: 'no-es-correo' })).status, 400)
    assert.equal((await call(user, { ...okBody, to: '' })).body.code, 'NO_RECIPIENTS')
    assert.equal((await call(user, { ...okBody, fileName: 'x.pdf', mimetype: 'application/pdf', base64: Buffer.from('%PDF-1').toString('base64') })).status, 415)
    assert.equal((await call(user, { ...okBody, base64: Buffer.from('hola').toString('base64') })).status, 415)
    const r = await call(user, { ...okBody, sheetName: '<script>x</script>', filters: ['<b>ok</b>'] })
    assert.equal(r.status, 200)
    const html = (sent.at(-1) as { html: string }).html
    assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;'))
    assert.ok(!html.includes('<b>ok</b>'))
  })
})

test('respeta los permisos del cargo (descargar y enviar por correo)', async () => {
  const { send } = okSend()
  for (const off of ['dataExport', 'sendCorreo']) {
    await withApp({ featureEnabled: async (_r, _c, f) => f !== off, send: send as never }, async (call) => {
      const r = await call(user, okBody)
      assert.equal(r.status, 403)
      assert.equal((r.body.details as { feature: string }).feature, off)
    })
  }
  // El root no depende de los permisos del cargo, pero debe indicar la empresa.
  await withApp({ featureEnabled: async () => false, send: send as never }, async (call) => {
    assert.equal((await call({ role: 'root', user: 'root' }, okBody)).status, 400)
    assert.equal((await call({ role: 'root', user: 'root' }, { ...okBody, companyId: 'co1' })).status, 200)
  })
})

test('límite por hora, tamaño máximo y error del proveedor', async () => {
  const { send } = okSend()
  let t = 1_000_000
  await withApp({ featureEnabled: async () => true, send: send as never, now: () => t }, async (call) => {
    for (let i = 0; i < MAX_EMAILS_PER_HOUR; i++) assert.equal((await call(user, okBody)).status, 200)
    assert.equal((await call(user, okBody)).status, 429)
    assert.equal((await call({ ...user, uid: 'u2' }, okBody)).status, 200, 'el límite es por usuario')
    t += 3_600_001
    assert.equal((await call(user, okBody)).status, 200, 'pasada la hora se puede volver a enviar')
  })
  await withApp({ featureEnabled: async () => true, send: send as never, maxAttachmentBytes: () => 10 }, async (call) => {
    assert.equal((await call(user, okBody)).body.code, 'FILE_TOO_LARGE')
  })
  const failing = async () => ({ ok: false, provider: null, attempts: 1, durationMs: 1, fallbackUsed: false, error: { code: 'QUOTA_EXCEEDED', kind: 'retryable', message: 'Se agotó el cupo de correos.' } }) as never
  await withApp({ featureEnabled: async () => true, send: failing }, async (call) => {
    const r = await call(user, okBody)
    assert.ok(r.status >= 400)
    assert.equal(r.body.code, 'QUOTA_EXCEEDED')
  })
})
