import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readEmailConfig, buildStatus } from './config.js'

const codes = (c: ReturnType<typeof readEmailConfig>) => ({ w: c.warnings.map((x) => x.code), i: c.issues.map((x) => x.code) })

test('config: sin variables, en desarrollo usa console y en producción queda deshabilitado', () => {
  const dev = readEmailConfig({})
  assert.equal(dev.provider, 'console')
  assert.equal(dev.configured, true)
  const prod = readEmailConfig({ NODE_ENV: 'production' })
  assert.equal(prod.provider, null)
  assert.equal(prod.configured, false)
  assert.deepEqual(codes(prod).i, ['NO_PROVIDER'])
})

test('config: compatibilidad, solo RESEND_API_KEY y RESEND_FROM elige resend con aviso legacy', () => {
  const c = readEmailConfig({ NODE_ENV: 'production', RESEND_API_KEY: 're_x1234', RESEND_FROM: 'Klock <n@miempresa.com>' })
  assert.equal(c.provider, 'resend')
  assert.equal(c.configured, true)
  assert.deepEqual(codes(c).w, ['LEGACY_FROM_VARIABLE'])
})

test('config: resend sin remitente NO inventa onboarding@resend.dev', () => {
  const c = readEmailConfig({ NODE_ENV: 'production', RESEND_API_KEY: 're_x1234' })
  assert.equal(c.configured, false)
  assert.equal(c.from, undefined)
  assert.ok(c.issues.some((i) => i.code === 'FROM_MISSING'))
})

test('config: prioridad automática brevo > resend > mailjet > smtp', () => {
  const env = {
    NODE_ENV: 'production', EMAIL_FROM: 'a@miempresa.com', BREVO_API_KEY: 'k1234', RESEND_API_KEY: 'r1234',
    MAILJET_API_KEY: 'm', MAILJET_SECRET_KEY: 's', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p',
  }
  assert.equal(readEmailConfig(env).provider, 'brevo')
  assert.equal(readEmailConfig({ ...env, BREVO_API_KEY: '' }).provider, 'resend')
  assert.equal(readEmailConfig({ ...env, BREVO_API_KEY: '', RESEND_API_KEY: '' }).provider, 'mailjet')
  assert.equal(readEmailConfig({ ...env, BREVO_API_KEY: '', RESEND_API_KEY: '', MAILJET_SECRET_KEY: '' }).provider, 'smtp')
})

test('config: EMAIL_PROVIDER explícito manda; brevo sin EMAIL_FROM no hereda RESEND_FROM', () => {
  const c = readEmailConfig({ NODE_ENV: 'production', EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k1234', RESEND_FROM: 'x@y.com' })
  assert.equal(c.provider, 'brevo')
  assert.equal(c.configured, false)
  assert.ok(c.issues.some((i) => i.code === 'FROM_MISSING'))
})

test('config: faltan credenciales y valores inválidos', () => {
  const c = readEmailConfig({ EMAIL_PROVIDER: 'mailjet', EMAIL_FROM: 'a@b.com', MAILJET_API_KEY: 'x' })
  assert.equal(c.configured, false)
  assert.deepEqual(c.issues.filter((i) => i.code === 'MISSING_VAR').map((i) => i.variable), ['MAILJET_SECRET_KEY'])
  const bad = readEmailConfig({ EMAIL_PROVIDER: 'sendgrid' })
  assert.equal(bad.configured, false)
  assert.ok(bad.issues.some((i) => i.code === 'INVALID_VALUE' && i.variable === 'EMAIL_PROVIDER'))
  assert.equal(readEmailConfig({ EMAIL_PROVIDER: 'disabled' }).configured, false)
  const t = readEmailConfig({ EMAIL_TIMEOUT_MS: '5', EMAIL_MAX_ATTEMPTS: '9' })
  assert.equal(t.timeoutMs, 15000)
  assert.equal(t.maxAttempts, 3)
})

test('config: avisos', () => {
  const g = readEmailConfig({ EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k1234', EMAIL_FROM: 'x@gmail.com', EMAIL_REDIRECT_TO: 'qa@e.com' })
  assert.deepEqual(codes(g).w.sort(), ['FREE_MAIL_SENDER', 'REDIRECT_ACTIVE'])
  assert.equal(buildStatus(g).mode, 'test')
  const r = readEmailConfig({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'r1234', EMAIL_FROM: 'Klock <onboarding@resend.dev>' })
  assert.ok(codes(r).w.includes('RESEND_SANDBOX_FROM'))
  const s = readEmailConfig({ EMAIL_PROVIDER: 'smtp', SMTP_HOST: 'h', SMTP_USER: 'u@e.com', SMTP_PASS: 'p', RENDER: 'true' })
  assert.ok(codes(s).w.includes('SMTP_ON_RENDER'))
  const p = readEmailConfig({ NODE_ENV: 'production', EMAIL_PROVIDER: 'console' })
  assert.ok(codes(p).w.includes('TEST_PROVIDER_IN_PRODUCTION'))
})

test('config: respaldo válido, mismo proveedor inválido, credenciales faltantes', () => {
  const base = { EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'k1234', EMAIL_FROM: 'a@miempresa.com' }
  const ok = readEmailConfig({ ...base, EMAIL_FALLBACK_PROVIDER: 'mailjet', MAILJET_API_KEY: 'm', MAILJET_SECRET_KEY: 's' })
  assert.equal(ok.fallback, 'mailjet')
  assert.equal(ok.fallbackFrom?.email, 'a@miempresa.com')
  assert.equal(readEmailConfig({ ...base, EMAIL_FALLBACK_PROVIDER: 'brevo' }).fallback, null)
  const miss = readEmailConfig({ ...base, EMAIL_FALLBACK_PROVIDER: 'mailjet' })
  assert.equal(miss.fallback, null)
  assert.equal(miss.configured, true)
})

test('config: status() no contiene ningún secreto', () => {
  const env = {
    EMAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'SECRETO-BREVO-9999', EMAIL_FROM: 'Ommex <a@miempresa.com>',
    RESEND_API_KEY: 'SECRETO-RESEND-9999', MAILJET_API_KEY: 'SECRETO-MJ-1', MAILJET_SECRET_KEY: 'SECRETO-MJ-2', SMTP_PASS: 'SECRETO-SMTP',
    SMTP_HOST: 'h', SMTP_USER: 'u',
  }
  const json = JSON.stringify(buildStatus(readEmailConfig(env)))
  assert.ok(!json.includes('SECRETO'))
  assert.ok(json.includes('miempresa.com'))
})
