/**
 * Servicio común de correo (ver docs/arquitectura/2026-12-07-correo-gratuito.md).
 * No se reexporta desde core/index.ts para no arrastrar nodemailer a todo el backend.
 */
import { readEmailConfig, buildStatus } from './config.js'
import { createEmailService, type EmailService } from './service.js'
import { maskEmail } from './errors.js'
import type { EmailMessage, EmailStatus, ProviderCapabilities, SendEmailOptions, SendEmailResult } from './types.js'

let singleton: EmailService | null = null

/** Singleton perezoso: lee process.env en la primera llamada. */
export function getEmailService(): EmailService {
  if (!singleton) singleton = createEmailService({ config: readEmailConfig(process.env) })
  return singleton
}

/** Envía un correo. NUNCA rechaza: cualquier fallo vuelve como { ok: false }. */
export function sendEmail(msg: EmailMessage, opts?: SendEmailOptions): Promise<SendEmailResult> {
  try {
    return getEmailService().send(msg, opts)
  } catch {
    return Promise.resolve({
      ok: false, provider: null, attempts: 0, durationMs: 0, fallbackUsed: false,
      error: { code: 'UNKNOWN', kind: 'retryable', message: 'El servicio de correo no responde. Inténtalo de nuevo en unos minutos.' },
    })
  }
}

export function getEmailStatus(): EmailStatus { return getEmailService().status() }
export function getEmailCapabilities(): ProviderCapabilities | null { return getEmailService().capabilities() }

export function resetEmailServiceForTests(): void { singleton = null }
/** Solo pruebas: inyecta un servicio. */
export function setEmailServiceForTests(svc: EmailService | null): void { singleton = svc }

/** Una línea de arranque, sin secretos (remitente enmascarado). */
export function emailStartupLine(env: Record<string, string | undefined> = process.env): string {
  const c = readEmailConfig(env)
  const s = buildStatus(c)
  return `[email] proveedor=${s.provider ?? 'ninguno'} respaldo=${s.fallback ?? 'none'} remitente=${c.from ? maskEmail(c.from.email) : '-'} modo=${s.mode} configurado=${s.configured}` +
    ` avisos=${s.warnings.map((w) => w.code).join(',') || '-'}${s.issues.length ? ` problemas=${s.issues.map((i) => i.variable ?? i.code).join(',')}` : ''}`
}

export { createEmailService } from './service.js'
export type { EmailService } from './service.js'
export { readEmailConfig, buildStatus } from './config.js'
export { defineTemplate, systemTestTemplate } from './templates.js'
export type { RenderedEmail } from './templates.js'
export { html, raw, escapeHtml, safeUrl, htmlToText, layout } from './html.js'
export type { SafeHtml } from './html.js'
export { messageFor, maskEmail } from './errors.js'
export type * from './types.js'
