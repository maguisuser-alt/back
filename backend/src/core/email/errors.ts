import type { EmailErrorCode, EmailErrorKind } from './types.js'

/** Error clasificado que lanzan los adaptadores. Nunca lleva texto crudo del proveedor hacia el usuario. */
export class EmailProviderError extends Error {
  constructor(
    readonly code: EmailErrorCode,
    readonly kind: EmailErrorKind,
    readonly detail?: string,
    readonly providerStatus?: number,
    readonly retryAfterMs?: number,
  ) {
    super(code)
    this.name = 'EmailProviderError'
  }
}

const MSG_CONFIG = 'El correo del servidor está mal configurado. Avisa al administrador.'
const MSG_DOWN = 'El servicio de correo no responde. Inténtalo de nuevo en unos minutos.'

const MESSAGES: Record<EmailErrorCode, string> = {
  EMAIL_DISABLED: 'El envío de correo no está configurado en el servidor. Avisa al administrador.',
  CONFIG_INVALID: MSG_CONFIG,
  PROVIDER_AUTH: MSG_CONFIG,
  SENDER_NOT_VERIFIED: MSG_CONFIG,
  SMTP_BLOCKED: MSG_CONFIG,
  INVALID_RECIPIENT: 'Hay una dirección de correo no válida.',
  TOO_MANY_RECIPIENTS: 'Demasiados destinatarios para un solo envío.',
  ATTACHMENTS_TOO_LARGE: 'Los adjuntos superan el tamaño permitido.',
  RECIPIENT_REJECTED: 'El proveedor rechazó la dirección de destino.',
  PROVIDER_REJECTED: 'El proveedor de correo rechazó el mensaje.',
  INVALID_MESSAGE: 'El proveedor de correo rechazó el mensaje.',
  QUOTA_EXCEEDED: 'Se alcanzó el límite diario de correos gratuitos. Se podrá enviar de nuevo mañana.',
  RATE_LIMITED: MSG_DOWN,
  PROVIDER_UNAVAILABLE: MSG_DOWN,
  NETWORK: MSG_DOWN,
  TIMEOUT: MSG_DOWN,
  UNKNOWN: MSG_DOWN,
}

/** Mensaje fijo en español para el usuario final. */
export function messageFor(code: EmailErrorCode): string {
  return MESSAGES[code] ?? MSG_DOWN
}

/** Enmascara un correo: compras@cliente.com -> c***@cliente.com */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at <= 0) return '***'
  return `${email[0]}***${email.slice(at)}`
}

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

/**
 * Sanea texto técnico para logs/endpoint admin: quita secretos, enmascara
 * correos, colapsa espacios y recorta a `max` caracteres.
 */
export function sanitizeDetail(text: unknown, secrets: Array<string | undefined> = [], max = 200): string {
  let s = typeof text === 'string' ? text : text == null ? '' : String(text)
  for (const secret of secrets) {
    if (secret && secret.length >= 4) s = s.split(secret).join('***')
  }
  s = s.replace(EMAIL_IN_TEXT, (m) => maskEmail(m)).replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** HTTP para el envío manual de un registro (plan §10.2). */
export function httpStatusForSend(code: EmailErrorCode, kind: EmailErrorKind): number {
  if (code === 'INVALID_RECIPIENT' || code === 'TOO_MANY_RECIPIENTS') return 400
  if (kind === 'config') return 503
  if (kind === 'permanent') return 502
  return 503
}
