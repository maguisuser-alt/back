/**
 * Estado y prueba del correo. Montado en adminRouter (requireAdmin: JWT root o X-Admin-Token).
 *  - GET  /email/status  -> configuración sin secretos.
 *  - POST /email/test    -> { to, note?, dryRun? } envía (o verifica sin enviar) un correo de prueba.
 * Los handlers son funciones puras para poder probarlos sin servidor HTTP.
 */
import { Router } from 'express'
import { getEmailService, messageFor, systemTestTemplate } from '../../../core/email/index.js'
import type { EmailErrorCode, EmailService } from '../../../core/email/index.js'
import { parseAddress } from '../../../core/email/address.js'

export interface HandlerResult { status: number; body: Record<string, unknown> }

/** Limitador en memoria (por servidor): `max` pruebas por `windowMs`. */
export function createTestLimiter(max = 5, windowMs = 10 * 60 * 1000, now: () => number = Date.now) {
  let hits: number[] = []
  return {
    /** true si se permite (y la cuenta); false si se excedió el límite. */
    tryAcquire(): boolean {
      const t = now()
      hits = hits.filter((h) => t - h < windowMs)
      if (hits.length >= max) return false
      hits.push(t)
      return true
    },
  }
}
export type TestLimiter = ReturnType<typeof createTestLimiter>

export function handleEmailStatus(svc: EmailService): HandlerResult {
  return { status: 200, body: { ...svc.status() } }
}

const HTTP_BY_CODE: Partial<Record<EmailErrorCode, number>> = {
  INVALID_RECIPIENT: 400, INVALID_MESSAGE: 400, TOO_MANY_RECIPIENTS: 400, ATTACHMENTS_TOO_LARGE: 400,
  EMAIL_DISABLED: 503, CONFIG_INVALID: 503,
  PROVIDER_AUTH: 502, SENDER_NOT_VERIFIED: 502, SMTP_BLOCKED: 502, RECIPIENT_REJECTED: 502, PROVIDER_REJECTED: 502,
}

export function handleEmailTest(
  body: unknown,
  svc: EmailService,
  limiter: TestLimiter,
  env: Record<string, string | undefined> = process.env,
): Promise<HandlerResult> {
  return run(body, svc, limiter, env).catch(() => ({
    status: 500,
    body: { ok: false, message: 'No se pudo ejecutar la prueba de correo.', code: 'UNKNOWN' },
  }))
}

async function run(body: unknown, svc: EmailService, limiter: TestLimiter, env: Record<string, string | undefined>): Promise<HandlerResult> {
  const b = (body && typeof body === 'object' ? body : {}) as { to?: unknown; note?: unknown; dryRun?: unknown }
  const bad = (code: EmailErrorCode, message: string): HandlerResult => ({ status: 400, body: { ok: false, message, code, kind: 'permanent' } })

  if (typeof b.to !== 'string' || b.to.includes(',') || !parseAddress(b.to)) {
    return bad('INVALID_RECIPIENT', 'Indica en "to" una sola dirección de correo válida.')
  }
  let note: string | undefined
  if (b.note !== undefined) {
    if (typeof b.note !== 'string' || b.note.length > 200) return bad('INVALID_MESSAGE', 'La nota debe ser texto de hasta 200 caracteres.')
    note = b.note.trim() || undefined
  }
  const dryRun = b.dryRun === true

  const status = svc.status()
  if (!status.configured) {
    const vars = [...new Set(status.issues.map((i) => i.variable).filter(Boolean))]
    const code: EmailErrorCode = status.provider ? 'CONFIG_INVALID' : 'EMAIL_DISABLED'
    const base = messageFor(code)
    return {
      status: 503,
      body: { ok: false, message: vars.length ? `${base} Variables a revisar: ${vars.join(', ')}.` : base, code, kind: 'config', provider: status.provider, issues: status.issues },
    }
  }

  // Verificación sin enviar: solo comprueba configuración y destinatario.
  if (dryRun) {
    return { status: 200, body: { ok: true, dryRun: true, provider: status.provider, mode: status.mode, from: status.from, fallback: status.fallback, issues: status.issues, warnings: status.warnings } }
  }

  if (!limiter.tryAcquire()) {
    return { status: 429, body: { ok: false, message: 'Demasiadas pruebas seguidas; espera unos minutos.', code: 'TEST_RATE_LIMITED', kind: 'retryable' } }
  }

  const serverRole = env.WHATSAPP_ROLE === 'relay' ? 'relay' : 'principal'
  const rendered = systemTestTemplate({
    provider: status.provider ?? 'desconocido',
    serverRole,
    sentAtIso: new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
    ...(note ? { note } : {}),
  })
  const r = await svc.send(
    { category: 'system.test', to: b.to, subject: rendered.subject, html: rendered.html, text: rendered.text },
    { maxAttempts: 1, timeoutMs: 15000, deadlineMs: 15000, allowFallback: false },
  )
  if (r.ok) {
    return { status: 200, body: { ok: true, provider: r.provider, messageId: r.messageId, attempts: r.attempts, durationMs: r.durationMs, serverRole, ...(r.redirectedTo ? { redirectedTo: r.redirectedTo } : {}) } }
  }
  const e = r.error
  const httpStatus = HTTP_BY_CODE[e.code] ?? 503
  return {
    status: httpStatus,
    body: { ok: false, message: e.message, code: e.code, kind: e.kind, provider: r.provider, ...(e.detail ? { detail: e.detail } : {}) },
  }
}

const limiter = createTestLimiter()
export const adminEmailRouter = Router()

adminEmailRouter.get('/status', (_req, res) => {
  const r = handleEmailStatus(getEmailService())
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body)
})

adminEmailRouter.post('/test', async (req, res) => {
  const r = await handleEmailTest(req.body, getEmailService(), limiter)
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body)
})
