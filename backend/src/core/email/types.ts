/** Tipos públicos del servicio común de correo (ver docs/arquitectura/2026-12-07-correo-gratuito.md §5.1). */

export type EmailProviderName = 'brevo' | 'resend' | 'mailjet' | 'smtp' | 'console' | 'file'

export interface EmailAddress {
  /** Dirección; el dominio se normaliza a minúsculas. */
  email: string
  /** Nombre visible; sin \r \n " < >. */
  name?: string
}
/** 'a@b.com', 'Nombre <a@b.com>' o { email, name }. */
export type EmailAddressInput = string | EmailAddress

export interface EmailAttachment {
  /** Se sanea: sin rutas, sin \r\n, máx. 120 caracteres. */
  filename: string
  /** Buffer o base64 (string). */
  content: Buffer | string
  contentType?: string
}

/** Categoría para logs y tags. Evita texto libre. */
export type EmailCategory =
  | 'system.test'
  | 'tracer.operation-report'
  | 'tracer.operation-auto'
  | 'tracer.table-export'
  | 'turnos.password-reset'
  | 'turnos.welcome'
  | 'turnos.turn-request'
  | 'turnos.turn-request-update'
  | 'academia.invitation'

export interface EmailMessage {
  category: EmailCategory
  to: EmailAddressInput | EmailAddressInput[]
  cc?: EmailAddressInput[]
  bcc?: EmailAddressInput[]
  replyTo?: EmailAddressInput
  subject: string
  html?: string
  text?: string
  attachments?: EmailAttachment[]
  /** Clave estable para no enviar dos veces lo mismo (8..128, [A-Za-z0-9:_.-]). */
  idempotencyKey?: string
  /** Etiquetas sin datos personales. Máx. 5; clave y valor [A-Za-z0-9_-]{1,50}. */
  tags?: Record<string, string>
}

export interface SendEmailOptions {
  maxAttempts?: number
  timeoutMs?: number
  deadlineMs?: number
  allowFallback?: boolean
  signal?: AbortSignal
}

export type EmailErrorKind = 'config' | 'permanent' | 'retryable'

export type EmailErrorCode =
  | 'EMAIL_DISABLED' | 'CONFIG_INVALID' | 'PROVIDER_AUTH' | 'SENDER_NOT_VERIFIED' | 'SMTP_BLOCKED'
  | 'INVALID_MESSAGE' | 'INVALID_RECIPIENT' | 'TOO_MANY_RECIPIENTS' | 'ATTACHMENTS_TOO_LARGE'
  | 'RECIPIENT_REJECTED' | 'PROVIDER_REJECTED'
  | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'PROVIDER_UNAVAILABLE' | 'NETWORK' | 'TIMEOUT' | 'UNKNOWN'

export interface EmailFailure {
  code: EmailErrorCode
  kind: EmailErrorKind
  /** Mensaje en español apto para el usuario final. Nunca incluye texto del proveedor ni secretos. */
  message: string
  provider?: EmailProviderName
  providerStatus?: number
  retryAfterMs?: number
  /** Detalle técnico saneado (≤ 200 caracteres). Solo para logs y el endpoint de admin. */
  detail?: string
}

export type SendEmailResult =
  | {
      ok: true
      provider: EmailProviderName
      messageId?: string
      attempts: number
      durationMs: number
      fallbackUsed: boolean
      deduped: boolean
      redirectedTo?: string[]
    }
  | {
      ok: false
      provider: EmailProviderName | null
      error: EmailFailure
      attempts: number
      durationMs: number
      fallbackUsed: boolean
    }

export interface ProviderCapabilities {
  maxRecipients: number
  /** Suma de adjuntos ANTES de base64. */
  maxAttachmentBytes: number
  idempotency: boolean
}

export type EmailWarningCode =
  | 'RESEND_SANDBOX_FROM'
  | 'FREE_MAIL_SENDER'
  | 'SMTP_ON_RENDER'
  | 'TEST_PROVIDER_IN_PRODUCTION'
  | 'REDIRECT_ACTIVE'
  | 'LEGACY_FROM_VARIABLE'

export interface EmailStatus {
  configured: boolean
  mode: 'live' | 'test'
  provider: EmailProviderName | null
  fallback: EmailProviderName | null
  from?: string
  fromDomain?: string
  replyTo?: string
  capabilities?: ProviderCapabilities
  issues: Array<{ code: 'NO_PROVIDER' | 'FROM_MISSING' | 'MISSING_VAR' | 'INVALID_VALUE'; variable?: string; message: string }>
  warnings: Array<{ code: EmailWarningCode; message: string }>
}

/** Mensaje ya validado y normalizado que reciben los adaptadores. */
export interface NormalizedEmail {
  from: EmailAddress
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  replyTo?: EmailAddress
  subject: string
  html?: string
  /** Siempre presente. */
  text: string
  attachments: Array<{ filename: string; content: Buffer; contentType?: string }>
  idempotencyKey?: string
  /** Incluye `category`. */
  tags: Record<string, string>
}

export interface EmailProviderAdapter {
  readonly name: EmailProviderName
  readonly capabilities: ProviderCapabilities
  /** Envía UNA vez. Ante cualquier fallo lanza EmailProviderError ya clasificado. */
  send(msg: NormalizedEmail, ctx: { signal: AbortSignal }): Promise<{ messageId?: string }>
}
