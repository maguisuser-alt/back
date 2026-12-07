import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createBrevoAdapter } from './brevo.js'
import { createResendAdapter } from './resend.js'
import { createMailjetAdapter } from './mailjet.js'
import { createSmtpAdapter, classifySmtpError } from './smtp.js'
import { createConsoleAdapter } from './console.js'
import { createFileAdapter } from './file.js'
import { EmailProviderError } from '../errors.js'
import type { NormalizedEmail } from '../types.js'

const msg: NormalizedEmail = {
  from: { email: 'no-reply@miempresa.com', name: 'Ommex' },
  to: [{ email: 'cliente@ejemplo.com', name: 'Cliente' }],
  cc: [], bcc: [{ email: 'b@ejemplo.com' }],
  replyTo: { email: 'soporte@miempresa.com' },
  subject: 'Asunto', html: '<p>Hola</p>', text: 'Hola',
  attachments: [{ filename: 'a.txt', content: Buffer.from('hola'), contentType: 'text/plain' }],
  idempotencyKey: 'clave-1234567',
  tags: { category: 'system_test', company: 'c1' },
}

type Call = { url: string; init: RequestInit }
function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Call[] = []
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  }) as unknown as typeof fetch
  return { fn, calls }
}
const sig = () => new AbortController().signal
const fail = async (p: Promise<unknown>) => {
  try { await p } catch (e) { assert.ok(e instanceof EmailProviderError, String(e)); return e }
  assert.fail('debía lanzar')
}
const bodyOf = (c: Call) => JSON.parse(String(c.init.body))
const headersOf = (c: Call) => c.init.headers as Record<string, string>

test('brevo: petición exacta y éxito', async () => {
  const f = fakeFetch(201, { messageId: '<id@brevo>' })
  const r = await createBrevoAdapter({ apiKey: 'KEY-BREVO-1', fetch: f.fn }).send(msg, { signal: sig() })
  assert.equal(r.messageId, '<id@brevo>')
  assert.equal(f.calls[0].url, 'https://api.brevo.com/v3/smtp/email')
  assert.equal(headersOf(f.calls[0])['api-key'], 'KEY-BREVO-1')
  assert.equal(headersOf(f.calls[0])['idempotency-key'], undefined)
  const b = bodyOf(f.calls[0])
  assert.deepEqual(b.sender, { name: 'Ommex', email: 'no-reply@miempresa.com' })
  assert.deepEqual(b.to, [{ email: 'cliente@ejemplo.com', name: 'Cliente' }])
  assert.deepEqual(b.bcc, [{ email: 'b@ejemplo.com' }])
  assert.deepEqual(b.replyTo, { email: 'soporte@miempresa.com' })
  assert.equal(b.htmlContent, '<p>Hola</p>')
  assert.equal(b.textContent, 'Hola')
  assert.deepEqual(b.attachment, [{ name: 'a.txt', content: Buffer.from('hola').toString('base64') }])
  assert.deepEqual(b.tags, ['category:system_test', 'company:c1'])
})

test('brevo: clasificación de errores', async () => {
  const run = async (status: number, body: unknown, headers?: Record<string, string>) => {
    const f = fakeFetch(status, body, headers)
    return fail(createBrevoAdapter({ apiKey: 'KEY-BREVO-1', fetch: f.fn }).send(msg, { signal: sig() })) as Promise<EmailProviderError>
  }
  let e = await run(400, { code: 'invalid_parameter', message: 'Sender is not valid' })
  assert.equal(e.code, 'SENDER_NOT_VERIFIED'); assert.equal(e.kind, 'config')
  e = await run(400, { message: 'subject empty' }); assert.equal(e.code, 'PROVIDER_REJECTED'); assert.equal(e.kind, 'permanent')
  e = await run(401, { message: 'unrecognised IP address 1.2.3.4' }); assert.equal(e.code, 'PROVIDER_AUTH'); assert.match(e.detail ?? '', /unrecognised IP/)
  e = await run(403, 'x'); assert.equal(e.code, 'PROVIDER_AUTH')
  e = await run(402, { message: 'plan' }); assert.equal(e.code, 'QUOTA_EXCEEDED'); assert.equal(e.kind, 'retryable')
  e = await run(429, { message: 'too many' }, { 'retry-after': '3' }); assert.equal(e.code, 'RATE_LIMITED'); assert.equal(e.retryAfterMs, 3000)
  e = await run(429, { message: 'x' }, { 'x-sib-ratelimit-reset': '7' }); assert.equal(e.retryAfterMs, 7000)
  e = await run(429, { message: 'Daily limit exceeded' }); assert.equal(e.code, 'QUOTA_EXCEEDED')
  for (const s of [500, 503]) { e = await run(s, 'boom'); assert.equal(e.code, 'PROVIDER_UNAVAILABLE'); assert.equal(e.kind, 'retryable') }
})

test('brevo: la clave y los correos no aparecen en el detalle', async () => {
  const f = fakeFetch(400, { message: 'KEY-BREVO-1 falló para cliente@ejemplo.com' })
  const e = await fail(createBrevoAdapter({ apiKey: 'KEY-BREVO-1', fetch: f.fn }).send(msg, { signal: sig() })) as EmailProviderError
  assert.ok(!e.detail?.includes('KEY-BREVO-1') && !e.detail?.includes('cliente@'))
})

test('http: TypeError => NETWORK y abort/timeout => TIMEOUT', async () => {
  const net = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
  let e = await fail(createBrevoAdapter({ apiKey: 'KEY-BREVO-1', fetch: net }).send(msg, { signal: sig() })) as EmailProviderError
  assert.equal(e.code, 'NETWORK'); assert.equal(e.kind, 'retryable')
  const ac = new AbortController()
  const slow = ((_u: string, init: RequestInit) => new Promise((_, rej) => {
    init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })) as unknown as typeof fetch
  const p = createResendAdapter({ apiKey: 'r1234', fetch: slow }).send(msg, { signal: ac.signal })
  setTimeout(() => ac.abort(), 10)
  e = await fail(p) as EmailProviderError
  assert.equal(e.code, 'TIMEOUT')
})

test('resend: petición con Idempotency-Key y éxito', async () => {
  const f = fakeFetch(200, { id: 'abc' })
  const r = await createResendAdapter({ apiKey: 'RES-KEY-1', fetch: f.fn }).send(msg, { signal: sig() })
  assert.equal(r.messageId, 'abc')
  assert.equal(f.calls[0].url, 'https://api.resend.com/emails')
  assert.equal(headersOf(f.calls[0]).authorization, 'Bearer RES-KEY-1')
  assert.equal(headersOf(f.calls[0])['idempotency-key'], 'clave-1234567')
  const b = bodyOf(f.calls[0])
  assert.equal(b.from, 'Ommex <no-reply@miempresa.com>')
  assert.deepEqual(b.to, ['cliente@ejemplo.com'])
  assert.equal(b.reply_to, 'soporte@miempresa.com')
  assert.deepEqual(b.tags, [{ name: 'category', value: 'system_test' }, { name: 'company', value: 'c1' }])
  assert.equal(b.attachments[0].content, Buffer.from('hola').toString('base64'))
})

test('resend: clasificación de errores', async () => {
  const run = async (status: number, body: unknown, headers?: Record<string, string>) =>
    (await fail(createResendAdapter({ apiKey: 'RES-KEY-1', fetch: fakeFetch(status, body, headers).fn }).send(msg, { signal: sig() }))) as EmailProviderError
  assert.equal((await run(401, { message: 'API key is invalid' })).code, 'PROVIDER_AUTH')
  assert.equal((await run(403, { message: 'The domain is not verified' })).code, 'SENDER_NOT_VERIFIED')
  assert.equal((await run(403, { message: 'You can only send testing emails to your own email address' })).code, 'SENDER_NOT_VERIFIED')
  assert.equal((await run(403, { message: 'forbidden' })).code, 'PROVIDER_AUTH')
  assert.equal((await run(422, { message: 'Invalid `to` field' })).code, 'PROVIDER_REJECTED')
  assert.equal((await run(409, { message: 'conflict' })).code, 'PROVIDER_REJECTED')
  assert.equal((await run(429, { name: 'daily_quota_exceeded', message: 'x' })).code, 'QUOTA_EXCEEDED')
  const rl = await run(429, { message: 'rate' }, { 'retry-after': '2' })
  assert.equal(rl.code, 'RATE_LIMITED'); assert.equal(rl.retryAfterMs, 2000)
  assert.equal((await run(500, 'x')).code, 'PROVIDER_UNAVAILABLE')
})

test('mailjet: petición Basic, CustomID y éxito', async () => {
  const f = fakeFetch(200, { Messages: [{ Status: 'success', To: [{ MessageUUID: 'uuid-1' }] }] })
  const r = await createMailjetAdapter({ apiKey: 'MJ-A', secretKey: 'MJ-S', fetch: f.fn }).send(msg, { signal: sig() })
  assert.equal(r.messageId, 'uuid-1')
  assert.equal(f.calls[0].url, 'https://api.mailjet.com/v3.1/send')
  assert.equal(headersOf(f.calls[0]).authorization, `Basic ${Buffer.from('MJ-A:MJ-S').toString('base64')}`)
  const m = bodyOf(f.calls[0]).Messages[0]
  assert.deepEqual(m.From, { Email: 'no-reply@miempresa.com', Name: 'Ommex' })
  assert.equal(m.TextPart, 'Hola'); assert.equal(m.HTMLPart, '<p>Hola</p>'); assert.equal(m.CustomID, 'clave-1234567')
  assert.deepEqual(m.Attachments, [{ ContentType: 'text/plain', Filename: 'a.txt', Base64Content: Buffer.from('hola').toString('base64') }])
})

test('mailjet: clasificación de errores', async () => {
  const run = async (status: number, body: unknown) =>
    (await fail(createMailjetAdapter({ apiKey: 'MJ-A', secretKey: 'MJ-S', fetch: fakeFetch(status, body).fn }).send(msg, { signal: sig() }))) as EmailProviderError
  assert.equal((await run(401, { ErrorMessage: 'API key authentication/authorization failure' })).code, 'PROVIDER_AUTH')
  assert.equal((await run(400, { Messages: [{ Status: 'error', Errors: [{ ErrorMessage: 'Sender not validated' }] }] })).code, 'SENDER_NOT_VERIFIED')
  assert.equal((await run(400, { Messages: [{ Status: 'error', Errors: [{ ErrorMessage: 'Invalid subject' }] }] })).code, 'PROVIDER_REJECTED')
  assert.equal((await run(200, { Messages: [{ Status: 'error', Errors: [{ ErrorMessage: 'Invalid subject' }] }] })).code, 'PROVIDER_REJECTED')
  assert.equal((await run(429, {})).code, 'RATE_LIMITED')
  assert.equal((await run(503, 'x')).code, 'PROVIDER_UNAVAILABLE')
})

test('smtp: transporte falso y clasificación', async () => {
  let sent: Record<string, unknown> | undefined
  const ok = createSmtpAdapter({ host: 'h', port: 587, user: 'u', pass: 'SMTP-PASS', transport: { sendMail: async (o) => { sent = o; return { messageId: 'smtp-1' } } } })
  assert.equal((await ok.send(msg, { signal: sig() })).messageId, 'smtp-1')
  assert.equal(sent?.from, 'Ommex <no-reply@miempresa.com>')
  const mk = (err: object, onRender = false) => createSmtpAdapter({ host: 'h', port: 587, user: 'u', pass: 'SMTP-PASS', onRender, transport: { sendMail: async () => { throw Object.assign(new Error('x'), err) } } })
  const code = async (err: object, onRender = false) => ((await fail(mk(err, onRender).send(msg, { signal: sig() }))) as EmailProviderError).code
  assert.equal(await code({ code: 'EAUTH' }), 'PROVIDER_AUTH')
  assert.equal(await code({ code: 'ETIMEDOUT', command: 'CONN' }, true), 'SMTP_BLOCKED')
  assert.equal(await code({ code: 'ETIMEDOUT', command: 'CONN' }, false), 'NETWORK')
  assert.equal(await code({ responseCode: 450 }), 'PROVIDER_UNAVAILABLE')
  assert.equal(await code({ responseCode: 550 }), 'RECIPIENT_REJECTED')
  assert.equal(await code({ responseCode: 554 }), 'PROVIDER_REJECTED')
  assert.equal(classifySmtpError(new Error('?'), false, []).code, 'NETWORK')
})

test('console: imprime con correos enmascarados y no falla', async () => {
  const lines: string[] = []
  const r = await createConsoleAdapter({ log: (l) => lines.push(l) }).send(msg, { signal: sig() })
  assert.match(r.messageId ?? '', /^console-/)
  assert.ok(lines[0].includes('c***@ejemplo.com'))
  assert.ok(!lines[0].includes('cliente@ejemplo.com'))
})

test('file: escribe .html, .txt y .json sin el contenido de adjuntos', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'email-test-'))
  try {
    const r = await createFileAdapter({ dir: path.join(dir, 'sub') }).send(msg, { signal: sig() })
    assert.match(r.messageId ?? '', /^file-/)
    const files = await readdir(path.join(dir, 'sub'))
    assert.deepEqual(files.map((f) => path.extname(f)).sort(), ['.html', '.json', '.txt'])
    const json = JSON.parse(await readFile(path.join(dir, 'sub', files.find((f) => f.endsWith('.json'))!), 'utf8'))
    assert.equal(json.subject, 'Asunto')
    assert.deepEqual(json.attachments, [{ filename: 'a.txt', bytes: 4, contentType: 'text/plain' }])
    assert.ok(!JSON.stringify(json).includes(Buffer.from('hola').toString('base64')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
