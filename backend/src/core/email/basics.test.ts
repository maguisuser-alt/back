import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidEmail, parseAddress, parseAddressList, maskEmail } from './address.js'
import { validateMessage, sanitizeFilename } from './validate.js'
import { html, raw, escapeHtml, safeUrl, htmlToText, layout } from './html.js'
import { sanitizeDetail, messageFor } from './errors.js'
import { computeDelay, isRetryable } from './retry.js'
import { defineTemplate, systemTestTemplate } from './templates.js'
import type { EmailMessage, ProviderCapabilities } from './types.js'

const caps: ProviderCapabilities = { maxRecipients: 3, maxAttachmentBytes: 100, idempotency: false }
const ctx = { from: { email: 'no-reply@ejemplo.com', name: 'Ommex' } }
const base: EmailMessage = { category: 'system.test', to: 'a@b.com', subject: 'Hola', text: 'texto' }

test('address: direcciones válidas e inválidas', () => {
  assert.equal(isValidEmail('a@b.com'), true)
  for (const bad of ['a@b', 'a b@c.com', 'x@y.com\r\nBcc: z@w.com', 'a@b.com,c@d.com', '<a@b.com>', '', '.a@b.com', 'a..b@c.com']) {
    assert.equal(isValidEmail(bad), false, bad)
  }
  assert.equal(isValidEmail('a'.repeat(250) + '@b.com'), false)
})

test('address: parsea Nombre <correo>, normaliza dominio y separa comas', () => {
  assert.deepEqual(parseAddress('Juan Pérez <Juan@Ejemplo.COM>'), { email: 'Juan@ejemplo.com', name: 'Juan Pérez' })
  const { list, invalid } = parseAddressList('a@x.com, "Ana, M" <b@y.com>, malo')
  assert.equal(list.length, 2)
  assert.equal(list[1].name, 'Ana, M')
  assert.deepEqual(invalid, ['malo'])
})

test('address: el nombre visible no puede inyectar cabeceras', () => {
  const a = parseAddress({ email: 'a@b.com', name: 'Evil\r\nBcc: x@y.com' })
  assert.ok(a && !/[\r\n]/.test(a.name ?? ''))
})

test('maskEmail', () => {
  assert.equal(maskEmail('compras@cliente.com'), 'c***@cliente.com')
  assert.equal(maskEmail('raro'), '***')
})

test('validate: caso feliz, dedupe de destinatarios y texto derivado del html', () => {
  const r = validateMessage({ ...base, to: 'a@b.com, A@B.com', cc: ['c@d.com', 'a@b.com'], text: undefined, html: '<p>Hola</p>' }, caps, ctx)
  assert.ok(r.ok)
  if (r.ok) {
    assert.equal(r.value.to.length, 1)
    assert.equal(r.value.cc.length, 1)
    assert.equal(r.value.text, 'Hola')
    assert.equal(r.value.tags.category, 'system_test')
  }
})

test('validate: rechaza destinatario inválido, vacío, asunto con salto y exceso de destinatarios', () => {
  const code = (m: Partial<EmailMessage>) => { const r = validateMessage({ ...base, ...m } as EmailMessage, caps, ctx); return r.ok ? 'OK' : r.failure.code }
  assert.equal(code({ to: 'a@b' }), 'INVALID_RECIPIENT')
  assert.equal(code({ to: [] }), 'INVALID_RECIPIENT')
  assert.equal(code({ to: 'x@y.com\r\nBcc: z@w.com' }), 'INVALID_RECIPIENT')
  assert.equal(code({ subject: 'a\nb' }), 'INVALID_MESSAGE')
  assert.equal(code({ subject: '   ' }), 'INVALID_MESSAGE')
  assert.equal(code({ subject: 'x'.repeat(201) }), 'INVALID_MESSAGE')
  assert.equal(code({ text: undefined, html: undefined }), 'INVALID_MESSAGE')
  assert.equal(code({ to: ['a@b.com', 'b@b.com', 'c@b.com', 'd@b.com'] }), 'TOO_MANY_RECIPIENTS')
  assert.equal(code({ idempotencyKey: 'corta' }), 'INVALID_MESSAGE')
  assert.equal(code({ tags: { a: 'ñ' } }), 'INVALID_MESSAGE')
  assert.equal(code({ tags: { a: '1', b: '1', c: '1', d: '1', e: '1', f: '1' } }), 'INVALID_MESSAGE')
})

test('validate: adjuntos con tope, base64 y nombres saneados', () => {
  const ok = validateMessage({ ...base, attachments: [{ filename: '../../etc/pa\r\nss.txt', content: Buffer.from('hola').toString('base64') }] }, caps, ctx)
  assert.ok(ok.ok)
  if (ok.ok) {
    assert.equal(ok.value.attachments[0].content.toString(), 'hola')
    assert.ok(!/[\r\n/]/.test(ok.value.attachments[0].filename))
  }
  const big = validateMessage({ ...base, attachments: [{ filename: 'a.bin', content: Buffer.alloc(101) }] }, caps, ctx)
  assert.ok(!big.ok && big.failure.code === 'ATTACHMENTS_TOO_LARGE')
  assert.equal(sanitizeFilename(''), 'adjunto')
})

test('html: html`` escapa, raw no, arreglos se concatenan', () => {
  assert.equal(html`<p>${'<script>'}</p>`.__html, '<p>&lt;script&gt;</p>')
  assert.equal(html`<p>${raw('<b>x</b>')}</p>`.__html, '<p><b>x</b></p>')
  assert.equal(html`<ul>${['a<', html`<li>b</li>`]}</ul>`.__html, '<ul>a&lt;<li>b</li></ul>')
  assert.equal(html`${null}${false}${undefined}`.__html, '')
  assert.equal(escapeHtml(`"'&`), '&quot;&#39;&amp;')
})

test('html: safeUrl y htmlToText', () => {
  assert.equal(safeUrl('javascript:alert(1)'), null)
  assert.equal(safeUrl('https://x.com/a" onerror="x'), null)
  assert.equal(safeUrl('https://x.com/a?b=1'), 'https://x.com/a?b=1')
  assert.equal(htmlToText('<p>Uno</p><p>Dos &amp; tres<br>cuatro</p>'), 'Uno\nDos & tres\ncuatro')
  assert.match(layout({ title: 'T<', body: html`<p>x</p>`, footer: 'a<b' }), /T&lt;.*a&lt;b/s)
})

test('errors: sanitizeDetail quita secretos y enmascara correos', () => {
  const d = sanitizeDetail('401 clave SECRETO123 usuario juan@ejemplo.com falló', ['SECRETO123'])
  assert.ok(!d.includes('SECRETO123') && !d.includes('juan@'))
  assert.ok(d.includes('j***@ejemplo.com'))
  assert.ok(sanitizeDetail('x'.repeat(500)).length <= 200)
  assert.match(messageFor('QUOTA_EXCEEDED'), /límite diario/)
})

test('retry: computeDelay con jitter y Retry-After; isRetryable', () => {
  assert.equal(computeDelay(1, undefined, () => 0.5), 1000)
  assert.equal(computeDelay(2, undefined, () => 0.5), 4000)
  assert.equal(computeDelay(1, 5000, () => 0.5), 5000)
  assert.equal(isRetryable({ code: 'PROVIDER_UNAVAILABLE', kind: 'retryable' }, false), true)
  assert.equal(isRetryable({ code: 'TIMEOUT', kind: 'retryable' }, false), false)
  assert.equal(isRetryable({ code: 'TIMEOUT', kind: 'retryable' }, true), true)
  assert.equal(isRetryable({ code: 'RATE_LIMITED', kind: 'retryable', retryAfterMs: 30000 }, false), false)
  assert.equal(isRetryable({ code: 'PROVIDER_AUTH', kind: 'config' }, false), false)
})

test('plantillas: escape de datos y texto obligatorio', () => {
  const r = systemTestTemplate({ provider: 'brevo', serverRole: 'principal', sentAtIso: 'hoy', note: '<img src=x onerror=alert(1)>' })
  assert.ok(!r.html.includes('<img src=x'))
  assert.ok(r.html.includes('&lt;img src=x'))
  assert.match(r.text, /Proveedor: brevo/)
  const t = defineTemplate<{ n: string }>({ id: 'system.test', subject: (p) => `Hola ${p.n}`, html: (p) => html`<p>${p.n}</p>`, text: (p) => p.n })
  assert.equal(t({ n: '<b>' }).subject, 'Hola <b>')
})
