import { parseAddress, formatAddress } from './address.js'
import type {
  EmailAddress, EmailProviderName, EmailStatus, EmailWarningCode, ProviderCapabilities,
} from './types.js'

const MB = 1024 * 1024

/** Límites conservadores por proveedor (ver plan §5.3). */
export const PROVIDER_CAPABILITIES: Record<EmailProviderName, ProviderCapabilities> = {
  brevo: { maxRecipients: 50, maxAttachmentBytes: 10 * MB, idempotency: false },
  resend: { maxRecipients: 50, maxAttachmentBytes: 25 * MB, idempotency: true },
  mailjet: { maxRecipients: 50, maxAttachmentBytes: 10 * MB, idempotency: false },
  smtp: { maxRecipients: 50, maxAttachmentBytes: 18 * MB, idempotency: false },
  console: { maxRecipients: 50, maxAttachmentBytes: 25 * MB, idempotency: true },
  file: { maxRecipients: 50, maxAttachmentBytes: 25 * MB, idempotency: true },
}

const PROVIDERS = ['brevo', 'resend', 'mailjet', 'smtp', 'console', 'file'] as const
const FREE_MAIL = /^(gmail\.com|googlemail\.com|hotmail\.com|outlook\.com|live\.com|yahoo\.[a-z.]+)$/i

type Env = Record<string, string | undefined>
type Issue = EmailStatus['issues'][number]
type Warning = EmailStatus['warnings'][number]

export interface EmailCredentials {
  brevoApiKey?: string
  resendApiKey?: string
  mailjetApiKey?: string
  mailjetSecretKey?: string
  smtp?: { host: string; port: number; user: string; pass: string }
}

export interface EmailConfig {
  configured: boolean
  provider: EmailProviderName | null
  fallback: EmailProviderName | null
  from?: EmailAddress
  fallbackFrom?: EmailAddress
  replyTo?: EmailAddress
  timeoutMs: number
  maxAttempts: number
  redirectTo?: string
  fileDir: string
  onRender: boolean
  creds: EmailCredentials
  issues: Issue[]
  warnings: Warning[]
}

const trim = (v: string | undefined): string | undefined => {
  const t = v?.trim()
  return t ? t : undefined
}

function intInRange(raw: string | undefined, def: number, min: number, max: number, name: string, issues: Issue[]): number {
  const v = trim(raw)
  if (v === undefined) return def
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) {
    issues.push({ code: 'INVALID_VALUE', variable: name, message: `${name} debe ser un entero entre ${min} y ${max}; se usa ${def}.` })
    return def
  }
  return n
}

function credentialsOf(env: Env): EmailCredentials {
  const port = Number(trim(env.SMTP_PORT) ?? 587)
  const host = trim(env.SMTP_HOST)
  const user = trim(env.SMTP_USER)
  const pass = env.SMTP_PASS ? env.SMTP_PASS : undefined
  return {
    brevoApiKey: trim(env.BREVO_API_KEY),
    resendApiKey: trim(env.RESEND_API_KEY),
    mailjetApiKey: trim(env.MAILJET_API_KEY),
    mailjetSecretKey: trim(env.MAILJET_SECRET_KEY),
    ...(host && user && pass ? { smtp: { host, port: Number.isFinite(port) ? port : 587, user, pass } } : {}),
  }
}

/** Variables que faltan para el proveedor. Vacío = completo. */
function missingVars(p: EmailProviderName, env: Env): string[] {
  switch (p) {
    case 'brevo': return trim(env.BREVO_API_KEY) ? [] : ['BREVO_API_KEY']
    case 'resend': return trim(env.RESEND_API_KEY) ? [] : ['RESEND_API_KEY']
    case 'mailjet': return ['MAILJET_API_KEY', 'MAILJET_SECRET_KEY'].filter((k) => !trim(env[k]))
    case 'smtp': return ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter((k) => !trim(env[k]))
    default: return []
  }
}

/** Remitente según el proveedor (plan §7, punto 4). `legacy` indica que se usó una variable heredada. */
function resolveFrom(p: EmailProviderName, env: Env): { raw?: string; variable?: string; legacy: boolean } {
  const emailFrom = trim(env.EMAIL_FROM)
  if (emailFrom) return { raw: emailFrom, variable: 'EMAIL_FROM', legacy: false }
  if (p === 'resend') {
    const v = trim(env.RESEND_FROM) ?? trim(env.SMTP_FROM)
    if (v) return { raw: v, variable: trim(env.RESEND_FROM) ? 'RESEND_FROM' : 'SMTP_FROM', legacy: true }
  }
  if (p === 'smtp') {
    const v = trim(env.SMTP_FROM) ?? trim(env.SMTP_USER)
    if (v) return { raw: v, variable: trim(env.SMTP_FROM) ? 'SMTP_FROM' : 'SMTP_USER', legacy: true }
  }
  if (p === 'console' || p === 'file') return { raw: 'Ommex (local) <no-reply@localhost.localdomain>', legacy: false }
  return { legacy: false }
}

/**
 * Lee la configuración de correo desde variables de entorno. Función PURA:
 * no toca la red ni el disco. Nunca lanza.
 */
export function readEmailConfig(env: Env): EmailConfig {
  const issues: Issue[] = []
  const warnings: Warning[] = []
  const warn = (code: EmailWarningCode, message: string) => { warnings.push({ code, message }) }
  const creds = credentialsOf(env)
  const production = trim(env.NODE_ENV) === 'production'

  // 1-3. Selección del proveedor principal.
  let provider: EmailProviderName | null = null
  let explicitDisabled = false
  const explicit = trim(env.EMAIL_PROVIDER)?.toLowerCase()
  if (explicit) {
    if (explicit === 'disabled' || explicit === 'none') explicitDisabled = true
    else if ((PROVIDERS as readonly string[]).includes(explicit)) provider = explicit as EmailProviderName
    else issues.push({ code: 'INVALID_VALUE', variable: 'EMAIL_PROVIDER', message: `EMAIL_PROVIDER="${explicit.slice(0, 20)}" no es válido. Usa: ${PROVIDERS.join(', ')}, disabled.` })
  } else {
    if (creds.brevoApiKey) provider = 'brevo'
    else if (creds.resendApiKey) provider = 'resend' // compatibilidad con el despliegue actual
    else if (creds.mailjetApiKey && creds.mailjetSecretKey) provider = 'mailjet'
    else if (creds.smtp) provider = 'smtp'
    else if (!production) provider = 'console'
    else issues.push({ code: 'NO_PROVIDER', message: 'No hay proveedor de correo configurado (define EMAIL_PROVIDER y sus credenciales).' })
  }

  // Credenciales del proveedor elegido.
  let configured = provider !== null
  if (provider) {
    const missing = missingVars(provider, env)
    for (const v of missing) issues.push({ code: 'MISSING_VAR', variable: v, message: `Falta la variable ${v} para el proveedor ${provider}.` })
    if (missing.length > 0) configured = false
  }

  // 4. Remitente.
  let from: EmailAddress | undefined
  if (provider) {
    const r = resolveFrom(provider, env)
    if (!r.raw) {
      issues.push({ code: 'FROM_MISSING', variable: 'EMAIL_FROM', message: 'Falta EMAIL_FROM (remitente verificado en el proveedor).' })
      configured = false
    } else {
      const parsed = parseAddress(r.raw)
      if (!parsed) {
        issues.push({ code: 'INVALID_VALUE', variable: r.variable ?? 'EMAIL_FROM', message: `${r.variable ?? 'EMAIL_FROM'} no es una dirección válida (formato: "Nombre <correo@dominio>").` })
        configured = false
      } else {
        from = parsed
        if (r.legacy) warn('LEGACY_FROM_VARIABLE', `Se usa ${r.variable} como remitente; define EMAIL_FROM.`)
      }
    }
  }

  // Respaldo opcional.
  let fallback: EmailProviderName | null = null
  let fallbackFrom: EmailAddress | undefined
  const fbName = trim(env.EMAIL_FALLBACK_PROVIDER)?.toLowerCase()
  if (fbName) {
    if (!(PROVIDERS as readonly string[]).includes(fbName) || fbName === 'console' || fbName === 'file') {
      issues.push({ code: 'INVALID_VALUE', variable: 'EMAIL_FALLBACK_PROVIDER', message: 'EMAIL_FALLBACK_PROVIDER debe ser brevo, resend, mailjet o smtp.' })
    } else if (fbName === provider) {
      issues.push({ code: 'INVALID_VALUE', variable: 'EMAIL_FALLBACK_PROVIDER', message: 'El respaldo no puede ser el mismo proveedor que el principal.' })
    } else {
      const fb = fbName as EmailProviderName
      const missing = missingVars(fb, env)
      const raw = trim(env.EMAIL_FALLBACK_FROM) ?? resolveFrom(fb, env).raw
      const parsed = raw ? parseAddress(raw) : null
      for (const v of missing) issues.push({ code: 'MISSING_VAR', variable: v, message: `Falta la variable ${v} para el respaldo ${fb}.` })
      if (!parsed) issues.push({ code: 'FROM_MISSING', variable: 'EMAIL_FALLBACK_FROM', message: 'Falta un remitente válido para el respaldo (EMAIL_FALLBACK_FROM o EMAIL_FROM).' })
      if (missing.length === 0 && parsed) { fallback = fb; fallbackFrom = parsed }
    }
  }

  // Reply-To.
  let replyTo: EmailAddress | undefined
  const rt = trim(env.EMAIL_REPLY_TO)
  if (rt) {
    replyTo = parseAddress(rt) ?? undefined
    if (!replyTo) issues.push({ code: 'INVALID_VALUE', variable: 'EMAIL_REPLY_TO', message: 'EMAIL_REPLY_TO no es una dirección válida; se ignora.' })
  }

  // Redirección de prueba.
  let redirectTo: string | undefined
  const rd = trim(env.EMAIL_REDIRECT_TO)
  if (rd) {
    const p = parseAddress(rd)
    if (p) redirectTo = p.email
    else issues.push({ code: 'INVALID_VALUE', variable: 'EMAIL_REDIRECT_TO', message: 'EMAIL_REDIRECT_TO no es una dirección válida; se ignora.' })
  }

  const timeoutMs = intInRange(env.EMAIL_TIMEOUT_MS, 15000, 3000, 60000, 'EMAIL_TIMEOUT_MS', issues)
  const maxAttempts = intInRange(env.EMAIL_MAX_ATTEMPTS, 3, 1, 5, 'EMAIL_MAX_ATTEMPTS', issues)

  // 5. Avisos.
  const domain = from?.email.split('@')[1]?.toLowerCase()
  if (provider === 'resend' && domain === 'resend.dev') {
    warn('RESEND_SANDBOX_FROM', 'El remitente es @resend.dev: Resend solo entrega al dueño de la cuenta. Verifica un dominio.')
  }
  if (domain && FREE_MAIL.test(domain) && provider !== 'smtp' && provider !== 'console' && provider !== 'file') {
    warn('FREE_MAIL_SENDER', 'El remitente es de un correo gratuito: los correos pueden llegar a spam. Autentica un dominio para mejorar la entrega.')
  }
  const onRender = trim(env.RENDER) === 'true'
  if (provider === 'smtp' && onRender) {
    warn('SMTP_ON_RENDER', 'Render Free bloquea el SMTP saliente (25, 465, 587): usa brevo, mailjet o resend.')
  }
  if ((provider === 'console' || provider === 'file') && production) {
    warn('TEST_PROVIDER_IN_PRODUCTION', 'El proveedor console/file no envía correos reales y está activo en producción.')
  }
  if (redirectTo) warn('REDIRECT_ACTIVE', 'EMAIL_REDIRECT_TO activo: todo correo se desvía a una sola dirección de prueba.')

  void explicitDisabled
  return {
    configured: configured && provider !== null,
    provider,
    fallback,
    ...(from ? { from } : {}),
    ...(fallbackFrom ? { fallbackFrom } : {}),
    ...(replyTo ? { replyTo } : {}),
    timeoutMs,
    maxAttempts,
    ...(redirectTo ? { redirectTo } : {}),
    fileDir: trim(env.EMAIL_FILE_DIR) ?? './tmp/emails',
    onRender,
    creds,
    issues,
    warnings,
  }
}

/** Estado público sin secretos. */
export function buildStatus(config: EmailConfig): EmailStatus {
  const p = config.provider
  const test = p === 'console' || p === 'file' || Boolean(config.redirectTo)
  return {
    configured: config.configured,
    mode: test ? 'test' : 'live',
    provider: p,
    fallback: config.fallback,
    ...(config.from ? { from: formatAddress(config.from), fromDomain: config.from.email.split('@')[1] } : {}),
    ...(config.replyTo ? { replyTo: formatAddress(config.replyTo) } : {}),
    ...(p ? { capabilities: PROVIDER_CAPABILITIES[p] } : {}),
    issues: config.issues,
    warnings: config.warnings,
  }
}
