import nodemailer from 'nodemailer'
import { EmailProviderError, sanitizeDetail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import { formatAddress } from '../address.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'

/** Lo mínimo de nodemailer que usamos (inyectable en pruebas). */
export interface SmtpTransportLike {
  sendMail(opts: Record<string, unknown>): Promise<{ messageId?: string }>
}

export function createSmtpAdapter(opts: {
  host: string
  port: number
  user: string
  pass: string
  onRender?: boolean
  transport?: SmtpTransportLike
}): EmailProviderAdapter {
  // Se crea una vez y se reutiliza.
  const transport: SmtpTransportLike = opts.transport ?? nodemailer.createTransport({
    host: opts.host,
    port: opts.port,
    secure: opts.port === 465,
    auth: { user: opts.user, pass: opts.pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  })
  const secrets = [opts.pass, opts.user]
  return {
    name: 'smtp',
    capabilities: PROVIDER_CAPABILITIES.smtp,
    async send(msg: NormalizedEmail) {
      try {
        const info = await transport.sendMail({
          from: formatAddress(msg.from),
          to: msg.to.map(formatAddress),
          cc: msg.cc.map(formatAddress),
          bcc: msg.bcc.map(formatAddress),
          ...(msg.replyTo ? { replyTo: formatAddress(msg.replyTo) } : {}),
          subject: msg.subject,
          text: msg.text,
          ...(msg.html ? { html: msg.html } : {}),
          attachments: msg.attachments.map((a) => ({ filename: a.filename, content: a.content, ...(a.contentType ? { contentType: a.contentType } : {}) })),
        })
        return { messageId: info.messageId }
      } catch (err) {
        throw classifySmtpError(err, Boolean(opts.onRender), secrets)
      }
    },
  }
}

export function classifySmtpError(err: unknown, onRender: boolean, secrets: Array<string | undefined>): EmailProviderError {
  if (err instanceof EmailProviderError) return err
  const e = err as { code?: string; responseCode?: number; command?: string; message?: string }
  const detail = sanitizeDetail(`${e?.code ?? ''} ${e?.responseCode ?? ''} ${e?.message ?? ''}`, secrets)
  const rc = typeof e?.responseCode === 'number' ? e.responseCode : undefined
  if (e?.code === 'EAUTH' || rc === 535) return new EmailProviderError('PROVIDER_AUTH', 'config', detail, rc)
  if (e?.code === 'ETIMEDOUT' || e?.code === 'ECONNREFUSED' || e?.code === 'ESOCKET' || e?.code === 'ECONNECTION') {
    if (onRender && (e.command === 'CONN' || e.command === undefined || e.code === 'ETIMEDOUT' || e.code === 'ECONNREFUSED')) {
      return new EmailProviderError('SMTP_BLOCKED', 'config', detail)
    }
    return new EmailProviderError('NETWORK', 'retryable', detail)
  }
  if (rc !== undefined) {
    if (rc >= 400 && rc < 500) return new EmailProviderError('PROVIDER_UNAVAILABLE', 'retryable', detail, rc)
    if (rc === 550 || rc === 551 || rc === 553) return new EmailProviderError('RECIPIENT_REJECTED', 'permanent', detail, rc)
    return new EmailProviderError('PROVIDER_REJECTED', 'permanent', detail, rc)
  }
  return new EmailProviderError('NETWORK', 'retryable', detail)
}
