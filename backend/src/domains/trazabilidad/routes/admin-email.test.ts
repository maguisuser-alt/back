import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleEmailStatus, handleEmailTest, createTestLimiter } from './admin-email.js'
import { createEmailService, readEmailConfig } from '../../../core/email/index.js'
import { EmailProviderError } from '../../../core/email/errors.js'
import type { EmailProviderAdapter } from '../../../core/email/index.js'

const quiet = { info() {}, warn() {}, error() {} }
const consoleSvc = (lines: string[] = []) => {
  const orig = console.info
  return {
    svc: createEmailService({ config: readEmailConfig({ EMAIL_PROVIDER: 'console' }), logger: quiet }),
    capture: async <T>(fn: () => Promise<T>) => { console.info = (l: string) => { lines.push(String(l)) }; try { return await fn() } finally { console.info = orig } },
  }
}
const failing = (code: ConstructorParameters<typeof EmailProviderError>[0], kind: ConstructorParameters<typeof EmailProviderError>[1], detail = 'detalle') => {
  const a: EmailProviderAdapter = { name: 'brevo', capabilities: { maxRecipients: 50, maxAttachmentBytes: 1e6, idempotency: false }, send: async () => { throw new EmailProviderError(code, kind, detail, 401) } }
  return createEmailService({ config: readEmailConfig({ EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'SECRETO-API-1', EMAIL_FROM: 'a@miempresa.com' }), adapters: { primary: a }, logger: quiet })
}

test('status: 200 con la configuración y sin secretos', () => {
  const svc = createEmailService({ config: readEmailConfig({ EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'SECRETO-API-1', EMAIL_FROM: 'Ommex <a@gmail.com>' }), logger: quiet })
  const r = handleEmailStatus(svc)
  assert.equal(r.status, 200)
  assert.equal(r.body.provider, 'brevo')
  assert.ok(!JSON.stringify(r.body).includes('SECRETO-API-1'))
  assert.ok((r.body.warnings as Array<{ code: string }>).some((w) => w.code === 'FREE_MAIL_SENDER'))
})

test('test: 200 con el adaptador console y el correo aparece en consola', async () => {
  const lines: string[] = []
  const { svc, capture } = consoleSvc(lines)
  const r = await capture(() => handleEmailTest({ to: 'tu-correo@ejemplo.com', note: 'Prueba' }, svc, createTestLimiter(), { WHATSAPP_ROLE: 'relay' }))
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.provider, 'console')
  assert.equal(r.body.serverRole, 'relay')
  assert.equal(r.body.attempts, 1)
  assert.ok(lines.some((l) => l.includes('Correo de prueba de Klock')))
})

test('test: dryRun verifica configuración sin enviar ni consumir el límite', async () => {
  const lines: string[] = []
  const { svc, capture } = consoleSvc(lines)
  const lim = createTestLimiter(1)
  const r = await capture(() => handleEmailTest({ to: 'tu-correo@ejemplo.com', dryRun: true }, svc, lim))
  assert.equal(r.status, 200)
  assert.equal(r.body.dryRun, true)
  assert.equal(lines.length, 0)
  assert.equal(lim.tryAcquire(), true)
})

test('test: 400 por destinatario inválido, varios o nota larga', async () => {
  const { svc } = consoleSvc()
  const lim = createTestLimiter()
  for (const body of [{}, { to: 'malo' }, { to: 'a@b.com, c@d.com' }, { to: 5 }, null, 'x']) {
    const r = await handleEmailTest(body, svc, lim)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal(r.body.code, 'INVALID_RECIPIENT')
  }
  const n = await handleEmailTest({ to: 'a@b.com', note: 'x'.repeat(201) }, svc, lim)
  assert.equal(n.status, 400); assert.equal(n.body.code, 'INVALID_MESSAGE')
})

test('test: la sexta prueba en la ventana responde 429', async () => {
  const { svc, capture } = consoleSvc()
  const lim = createTestLimiter(5, 600000, () => 1000)
  const codes: number[] = []
  await capture(async () => { for (let i = 0; i < 6; i++) codes.push((await handleEmailTest({ to: 'a@ejemplo.com' }, svc, lim)).status) })
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429])
})

test('test: el limitador libera la ventana con el tiempo', () => {
  let t = 0
  const lim = createTestLimiter(1, 1000, () => t)
  assert.equal(lim.tryAcquire(), true); assert.equal(lim.tryAcquire(), false)
  t = 1001
  assert.equal(lim.tryAcquire(), true)
})

test('test: sin proveedor da 503 EMAIL_DISABLED; sin remitente da 503 CONFIG_INVALID nombrando variables', async () => {
  const none = createEmailService({ config: readEmailConfig({ NODE_ENV: 'production' }), logger: quiet })
  const r = await handleEmailTest({ to: 'a@ejemplo.com' }, none, createTestLimiter())
  assert.equal(r.status, 503); assert.equal(r.body.code, 'EMAIL_DISABLED')
  const nofrom = createEmailService({ config: readEmailConfig({ NODE_ENV: 'production', EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k1234' }), logger: quiet })
  const r2 = await handleEmailTest({ to: 'a@ejemplo.com' }, nofrom, createTestLimiter())
  assert.equal(r2.status, 503); assert.equal(r2.body.code, 'CONFIG_INVALID')
  assert.match(String(r2.body.message), /EMAIL_FROM/)
})

test('test: PROVIDER_AUTH da 502 con detail y sin secretos; reintentable da 503', async () => {
  const r = await handleEmailTest({ to: 'a@ejemplo.com' }, failing('PROVIDER_AUTH', 'config', '401 unrecognised IP address'), createTestLimiter())
  assert.equal(r.status, 502); assert.equal(r.body.code, 'PROVIDER_AUTH')
  assert.equal(r.body.detail, '401 unrecognised IP address')
  assert.ok(!JSON.stringify(r.body).includes('SECRETO-API-1'))
  const q = await handleEmailTest({ to: 'a@ejemplo.com' }, failing('QUOTA_EXCEEDED', 'retryable'), createTestLimiter())
  assert.equal(q.status, 503); assert.equal(q.body.kind, 'retryable')
  const rej = await handleEmailTest({ to: 'a@ejemplo.com' }, failing('RECIPIENT_REJECTED', 'permanent'), createTestLimiter())
  assert.equal(rej.status, 502)
})
