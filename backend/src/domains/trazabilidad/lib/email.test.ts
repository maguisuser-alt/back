import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { sendOperationEmail, sendOperationEmailInBackground, collectAttachments, type OperationEmailData } from './email.js'
import { operationReportTemplate, operationSubject } from './email-templates/operation-report.js'
import { setEmailServiceForTests, resetEmailServiceForTests, createEmailService, readEmailConfig } from '../../../core/email/index.js'
import type { EmailMessage, EmailService, SendEmailResult } from '../../../core/email/index.js'

afterEach(() => resetEmailServiceForTests())

const op = (over: Partial<OperationEmailData> = {}): OperationEmailData => ({
  trackingCode: 'TRK-001', operationType: 'Entrada', vehiclePlate: 'ABC123', operatorName: 'Operador Uno',
  createdAt: '2026-12-07T10:00:00Z', completedAt: '2026-12-07T11:00:00Z', photos: [], products: [], ...over,
})
const okResult: SendEmailResult = { ok: true, provider: 'console', attempts: 1, durationMs: 1, fallbackUsed: false, deduped: false }

function fakeService(send: EmailService['send'], maxAtt = 10 * 1024 * 1024): EmailService {
  return { send, status: () => ({ configured: true, mode: 'test', provider: 'console', fallback: null, issues: [], warnings: [] }),
    capabilities: () => ({ maxRecipients: 50, maxAttachmentBytes: maxAtt, idempotency: true }) }
}

test('plantilla: un comentario con HTML sale escapado (B3) y no hay etiquetas inyectadas', () => {
  const evil = '<img src=x onerror=alert(1)>'
  const r = operationReportTemplate({
    ...op({
      operatorName: evil, operationType: `<script>x</script>`, vehiclePlate: '"><b>',
      photos: [{ driveUrl: 'https://cdn.ejemplo.com/a.jpg', comment: evil, stepName: evil }, { driveUrl: 'javascript:alert(1)', comment: 'x' }],
      products: [{ productCode: evil, labelData: { descripcion: evil }, photos: [{ driveUrl: 'https://cdn.ejemplo.com/p.jpg', comment: evil }] }],
    }),
    attachmentLinks: [],
  })
  assert.ok(!r.html.includes('<img src=x'))
  assert.ok(!r.html.includes('<script>x'))
  assert.ok(!r.html.includes('javascript:'))
  assert.ok(r.html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.match(r.text, /Registro TRK-001/)
  assert.match(r.text, /Operador: <img src=x/)
})

test('plantilla: texto con código y operador, y adjuntos grandes como enlaces', () => {
  const r = operationReportTemplate({ ...op(), attachmentLinks: [{ name: 'informe.pdf', url: 'https://cdn.ejemplo.com/informe.pdf' }] })
  assert.match(r.text, /TRK-001/)
  assert.match(r.text, /Operador Uno/)
  assert.match(r.text, /informe\.pdf: https:\/\/cdn\.ejemplo\.com\/informe\.pdf/)
  assert.ok(r.html.includes('href="https://cdn.ejemplo.com/informe.pdf"'))
  assert.match(r.html, /archivo grande/)
})

test('plantilla: el asunto no contiene saltos de línea aunque la placa los traiga y ≤ 200', () => {
  const s = operationSubject(op({ vehiclePlate: 'AB\r\nBcc: x@y.com', operationType: 'x'.repeat(300) }))
  assert.ok(!/[\r\n]/.test(s) && s.length <= 200)
  assert.equal(operationSubject(op()), 'Registro TRK-001 — Entrada · ABC123')
})

test('adjuntos: los que superan el presupuesto o fallan salen como enlace', async () => {
  const files: Record<string, Buffer | 'fail'> = {
    'https://x.com/a.mp3': Buffer.alloc(60), 'https://x.com/b.pdf': Buffer.alloc(60), 'https://x.com/c.pdf': 'fail',
  }
  const fetchFn = (async (url: string) => {
    const f = files[url]
    if (f === 'fail') throw new Error('red')
    return new Response(f as Buffer, { status: 200 })
  }) as never
  const data = op({ photos: [
    { driveUrl: 'https://x.com/a.mp3', mediaType: 'audio', fileName: 'a.mp3' },
    { driveUrl: 'https://x.com/b.pdf', mediaType: 'document', fileName: 'b.pdf' },
    { driveUrl: 'https://x.com/c.pdf', mediaType: 'document', fileName: 'c.pdf' },
    { driveUrl: 'https://x.com/img.jpg' },
  ] })
  const r = await collectAttachments(data, 100, fetchFn)
  assert.deepEqual(r.attachments.map((a) => a.filename), ['a.mp3'])
  assert.deepEqual(r.links.map((l) => l.name), ['b.pdf', 'c.pdf'])
})

test('fachada: usa categoría, clave de idempotencia y presupuestos por disparador', async () => {
  const seen: Array<{ m: EmailMessage; o: unknown }> = []
  setEmailServiceForTests(fakeService(async (m, o) => { seen.push({ m, o }); return okResult }))
  assert.ok((await sendOperationEmail('a@ejemplo.com, b@ejemplo.com', op(), { trigger: 'auto', companyId: 'emp-1' })).ok)
  assert.ok((await sendOperationEmail('a@ejemplo.com', op(), { trigger: 'manual' })).ok)
  assert.equal(seen[0].m.category, 'tracer.operation-auto')
  assert.match(String(seen[0].m.idempotencyKey), /^auto:TRK-001:/)
  assert.deepEqual(seen[0].m.tags, { company: 'emp-1' })
  assert.equal(seen[1].m.category, 'tracer.operation-report')
  assert.match(String(seen[1].m.idempotencyKey), /^manual:TRK-001:[0-9a-f]{12}:\d+$/)
  assert.deepEqual(seen[1].o, { maxAttempts: 2, timeoutMs: 8000, deadlineMs: 14000 })
  assert.equal((seen[0].o as { maxAttempts: number }).maxAttempts, 3)
})

test('regresión B1: sendOperationEmail no rechaza aunque el servicio y el render fallen', async () => {
  setEmailServiceForTests(fakeService(() => { throw new Error('kaboom') }))
  // Un registro roto (photos null) hace fallar el render/descarga.
  const r = await sendOperationEmail('a@ejemplo.com', { ...op(), photos: null as never }, { trigger: 'manual' })
  assert.equal(r.ok, false)
  const r2 = await sendOperationEmail('a@ejemplo.com', op(), { trigger: 'manual' })
  assert.equal(r2.ok, false)
})

test('regresión B1: el envío en segundo plano no produce unhandledRejection ni lanza', async () => {
  const rejections: unknown[] = []
  const onRej = (e: unknown) => { rejections.push(e) }
  process.on('unhandledRejection', onRej)
  const warn = console.warn; const err = console.error
  console.warn = () => {}; console.error = () => {}
  try {
    const rejecting = (async () => { throw new Error('rechazo') }) as never
    const throwing = (() => { throw new Error('síncrono') }) as never
    const failing = (async () => ({ ok: false, provider: null, attempts: 0, durationMs: 0, fallbackUsed: false, error: { code: 'PROVIDER_AUTH', kind: 'config', message: 'x' } })) as never
    assert.doesNotThrow(() => sendOperationEmailInBackground('a@ejemplo.com', op(), {}, rejecting))
    assert.doesNotThrow(() => sendOperationEmailInBackground('a@ejemplo.com', op(), {}, throwing))
    assert.doesNotThrow(() => sendOperationEmailInBackground('a@ejemplo.com', op(), {}, failing))
    // Y con el servicio real en modo disabled (producción sin variables).
    setEmailServiceForTests(createEmailService({ config: readEmailConfig({ NODE_ENV: 'production' }), logger: { info() {}, warn() {}, error() {} } }))
    assert.doesNotThrow(() => sendOperationEmailInBackground('a@ejemplo.com', op()))
    await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setImmediate(r))
  } finally {
    console.warn = warn; console.error = err
    process.off('unhandledRejection', onRej)
  }
  assert.deepEqual(rejections, [])
})
