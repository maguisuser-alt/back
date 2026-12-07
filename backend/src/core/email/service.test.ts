import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEmailService } from './service.js'
import { readEmailConfig } from './config.js'
import { EmailProviderError } from './errors.js'
import { sendEmail, resetEmailServiceForTests, setEmailServiceForTests, getEmailStatus } from './index.js'
import type { EmailMessage, EmailProviderAdapter, ProviderCapabilities } from './types.js'

const quietLogger = { info() {}, warn() {}, error() {} }
const baseEnv = { EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'KEY-1234', EMAIL_FROM: 'Ommex <no-reply@miempresa.com>' }
const msg: EmailMessage = { category: 'system.test', to: 'cliente@ejemplo.com', subject: 'Hola', text: 'Texto' }

type Step = 'ok' | EmailProviderError | Error | 'hang'
function adapter(name: EmailProviderAdapter['name'], steps: Step[], caps: Partial<ProviderCapabilities> = {}) {
  const calls: Array<Parameters<EmailProviderAdapter['send']>[0]> = []
  const a: EmailProviderAdapter = {
    name,
    capabilities: { maxRecipients: 50, maxAttachmentBytes: 1000, idempotency: false, ...caps },
    async send(m, ctx) {
      calls.push(m)
      const s = steps[Math.min(calls.length - 1, steps.length - 1)]
      if (s === 'ok') return { messageId: `${name}-${calls.length}` }
      if (s === 'hang') return new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('abort ignorado')))) 
      throw s
    },
  }
  return { a, calls }
}
const retry = (code: ConstructorParameters<typeof EmailProviderError>[0] = 'PROVIDER_UNAVAILABLE', retryAfterMs?: number) =>
  new EmailProviderError(code, 'retryable', 'x', 503, retryAfterMs)

function svc(primary: ReturnType<typeof adapter> | null, opts: { fallback?: ReturnType<typeof adapter>; env?: Record<string, string>; sleeps?: number[]; clock?: { t: number } } = {}) {
  const sleeps = opts.sleeps ?? []
  const clock = opts.clock ?? { t: 0 }
  const env = { ...baseEnv, ...(opts.fallback ? { EMAIL_FALLBACK_PROVIDER: 'mailjet', MAILJET_API_KEY: 'm', MAILJET_SECRET_KEY: 's' } : {}), ...(opts.env ?? {}) }
  return createEmailService({
    config: readEmailConfig(env),
    adapters: { primary: primary?.a ?? null, fallback: opts.fallback?.a ?? null },
    sleep: async (ms) => { sleeps.push(ms); clock.t += ms },
    now: () => clock.t,
    random: () => 0.5,
    logger: quietLogger,
  })
}

test('service: éxito al primer intento', async () => {
  const p = adapter('brevo', ['ok'])
  const r = await svc(p).send(msg)
  assert.ok(r.ok)
  if (r.ok) { assert.equal(r.attempts, 1); assert.equal(r.provider, 'brevo'); assert.equal(r.fallbackUsed, false) }
  assert.equal(p.calls[0].from.email, 'no-reply@miempresa.com')
})

test('service: dos 503 y luego éxito = 3 intentos con esperas de 1 s y 4 s', async () => {
  const sleeps: number[] = []
  const p = adapter('brevo', [retry(), retry(), 'ok'])
  const r = await svc(p, { sleeps }).send(msg)
  assert.ok(r.ok && r.attempts === 3)
  assert.deepEqual(sleeps, [1000, 4000])
})

test('service: permanentes y de configuración no se reintentan ni usan respaldo', async () => {
  for (const [code, kind] of [['PROVIDER_REJECTED', 'permanent'], ['PROVIDER_AUTH', 'config']] as const) {
    const p = adapter('brevo', [new EmailProviderError(code, kind, 'x', 400)])
    const fb = adapter('mailjet', ['ok'])
    const r = await svc(p, { fallback: fb }).send(msg)
    assert.ok(!r.ok && r.error.code === code && r.attempts === 1)
    assert.equal(fb.calls.length, 0)
  }
})

test('service: agota los intentos y devuelve ok:false sin rechazar', async () => {
  const p = adapter('brevo', [retry()])
  const r = await svc(p).send(msg)
  assert.ok(!r.ok && r.attempts === 3 && r.error.code === 'PROVIDER_UNAVAILABLE')
})

test('service: Retry-After de 30 s sale del bucle', async () => {
  const p = adapter('brevo', [retry('RATE_LIMITED', 30000), 'ok'])
  const r = await svc(p).send(msg)
  assert.ok(!r.ok && r.attempts === 1)
})

test('service: respaldo con QUOTA_EXCEEDED y con 5xx; no con PROVIDER_AUTH', async () => {
  let fb = adapter('mailjet', ['ok'])
  let r = await svc(adapter('brevo', [retry('QUOTA_EXCEEDED')]), { fallback: fb }).send(msg)
  assert.ok(r.ok && r.fallbackUsed && r.provider === 'mailjet' && r.attempts === 2)
  fb = adapter('mailjet', ['ok'])
  r = await svc(adapter('brevo', [retry()]), { fallback: fb }).send(msg)
  assert.ok(r.ok && r.fallbackUsed && r.attempts === 4)
  fb = adapter('mailjet', ['ok'])
  r = await svc(adapter('brevo', [new EmailProviderError('PROVIDER_AUTH', 'config')]), { fallback: fb }).send(msg)
  assert.ok(!r.ok); assert.equal(fb.calls.length, 0)
  fb = adapter('mailjet', ['ok'])
  r = await svc(adapter('brevo', [retry('QUOTA_EXCEEDED')]), { fallback: fb }).send(msg, { allowFallback: false })
  assert.ok(!r.ok); assert.equal(fb.calls.length, 0)
})

test('service: TIMEOUT en proveedor sin idempotencia no reintenta ni usa respaldo; con idempotencia sí reintenta', async () => {
  const fb = adapter('mailjet', ['ok'])
  const p = adapter('brevo', [retry('TIMEOUT')])
  let r = await svc(p, { fallback: fb }).send(msg)
  assert.ok(!r.ok && r.attempts === 1); assert.equal(fb.calls.length, 0)
  const p2 = adapter('resend', [retry('TIMEOUT'), 'ok'], { idempotency: true })
  r = await svc(p2).send(msg)
  assert.ok(r.ok && r.attempts === 2)
})

test('service: respeta el deadline', async () => {
  const p = adapter('brevo', [retry()])
  const r = await svc(p).send(msg, { deadlineMs: 1000, maxAttempts: 5 })
  assert.ok(!r.ok && r.attempts === 1) // la espera de 1 s ya agota el tiempo total
  const r2 = await svc(adapter('brevo', [retry()])).send(msg, { deadlineMs: 3000, maxAttempts: 5 })
  assert.ok(!r2.ok && r2.attempts === 2)
})

test('service: un adaptador que lanza Error genérico da UNKNOWN y no rechaza ni reintenta', async () => {
  const p = adapter('brevo', [new Error('kaboom con KEY-1234')])
  const r = await svc(p).send(msg)
  assert.ok(!r.ok && r.error.code === 'UNKNOWN' && r.attempts === 1)
  assert.ok(!r.ok && !JSON.stringify(r.error).includes('KEY-1234'))
})

test('service: timeout real aunque el adaptador ignore la señal', async () => {
  const p = adapter('brevo', ['hang'])
  const s = createEmailService({ config: readEmailConfig(baseEnv), adapters: { primary: p.a }, logger: quietLogger })
  const r = await s.send(msg, { timeoutMs: 20, maxAttempts: 1 })
  assert.ok(!r.ok && r.error.code === 'TIMEOUT')
})

test('service: validación local sin llamar al adaptador', async () => {
  const p = adapter('brevo', ['ok'])
  const r = await svc(p).send({ ...msg, to: 'malo' })
  assert.ok(!r.ok && r.error.code === 'INVALID_RECIPIENT' && r.error.kind === 'permanent' && r.attempts === 0)
  assert.equal(p.calls.length, 0)
  const big = await svc(p).send({ ...msg, attachments: [{ filename: 'a', content: Buffer.alloc(2000) }] })
  assert.ok(!big.ok && big.error.code === 'ATTACHMENTS_TOO_LARGE')
})

test('service: dedupe en vuelo, después de éxito y no tras fallo', async () => {
  const p = adapter('brevo', ['ok'])
  const s = svc(p)
  const m = { ...msg, idempotencyKey: 'clave-unica-1' }
  const [a, b] = await Promise.all([s.send(m), s.send(m)])
  assert.equal(p.calls.length, 1)
  assert.ok(a.ok && b.ok && (a.deduped || b.deduped))
  const c = await s.send(m)
  assert.ok(c.ok && c.deduped); assert.equal(p.calls.length, 1)

  const q = adapter('brevo', [new EmailProviderError('PROVIDER_REJECTED', 'permanent'), 'ok'])
  const s2 = svc(q)
  const m2 = { ...msg, idempotencyKey: 'clave-unica-2' }
  assert.ok(!(await s2.send(m2)).ok)
  assert.ok((await s2.send(m2)).ok)
  assert.equal(q.calls.length, 2)
})

test('service: EMAIL_REDIRECT_TO reemplaza destinatarios y prefija el asunto', async () => {
  const p = adapter('brevo', ['ok'])
  const r = await svc(p, { env: { EMAIL_REDIRECT_TO: 'qa@miempresa.com' } }).send({ ...msg, cc: ['otro@ejemplo.com'], html: '<p>x</p>' })
  assert.ok(r.ok)
  const sent = p.calls[0]
  assert.deepEqual(sent.to.map((a) => a.email), ['qa@miempresa.com'])
  assert.equal(sent.cc.length, 0)
  assert.equal(sent.subject, '[PRUEBA] Hola')
  assert.match(sent.text, /c\*\*\*@ejemplo\.com/)
  assert.ok(!sent.text.includes('cliente@ejemplo.com'))
  if (r.ok) assert.deepEqual(r.redirectedTo, ['q***@miempresa.com'])
})

test('service: sin proveedor devuelve EMAIL_DISABLED; remitente faltante CONFIG_INVALID', async () => {
  const none = createEmailService({ config: readEmailConfig({ NODE_ENV: 'production' }), logger: quietLogger })
  const r = await none.send(msg)
  assert.ok(!r.ok && r.error.code === 'EMAIL_DISABLED' && r.attempts === 0)
  const nofrom = createEmailService({ config: readEmailConfig({ NODE_ENV: 'production', EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k1234' }), logger: quietLogger })
  const r2 = await nofrom.send(msg)
  assert.ok(!r2.ok && r2.error.code === 'CONFIG_INVALID' && r2.error.kind === 'config')
})

test('service: los logs no contienen el cuerpo, la clave ni el correo completo', async () => {
  const lines: string[] = []
  const p = adapter('brevo', ['ok'])
  const s = createEmailService({
    config: readEmailConfig(baseEnv), adapters: { primary: p.a },
    logger: { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l), error: (l: string) => lines.push(l) },
  })
  await s.send({ ...msg, text: 'CUERPO-SECRETO' })
  const text = lines.join('\n')
  assert.ok(text.includes('c***@ejemplo.com'))
  assert.ok(!text.includes('CUERPO-SECRETO') && !text.includes('cliente@ejemplo.com') && !text.includes('KEY-1234'))
})

test('service: selección real con modo console (sin red) y singleton sendEmail nunca rechaza', async () => {
  const saved = { ...process.env }
  try {
    for (const k of ['EMAIL_PROVIDER', 'BREVO_API_KEY', 'RESEND_API_KEY', 'MAILJET_API_KEY', 'SMTP_HOST', 'EMAIL_FROM']) delete process.env[k]
    process.env.NODE_ENV = 'test'
    resetEmailServiceForTests()
    assert.equal(getEmailStatus().provider, 'console')
    const lines: string[] = []
    const orig = console.info
    console.info = (l: string) => { lines.push(String(l)) }
    try {
      const r = await sendEmail(msg)
      assert.ok(r.ok && r.provider === 'console')
    } finally { console.info = orig }
    assert.ok(lines.some((l) => l.includes('[email:console]')))
    // Un servicio que lanza: sendEmail igualmente resuelve.
    setEmailServiceForTests({ send: () => { throw new Error('boom') }, status: getEmailStatus, capabilities: () => null })
    const r2 = await sendEmail(msg)
    assert.ok(!r2.ok && r2.error.code === 'UNKNOWN')
  } finally {
    resetEmailServiceForTests()
    Object.assign(process.env, saved)
  }
})
