import { EmailProviderError, sanitizeDetail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'
import { doFetch, genericStatusError, parseRetryAfter, readBody, toBase64, type FetchLike } from './shared.js'

export const MAILJET_URL = 'https://api.mailjet.com/v3.1/send'

const pascal = (a: { email: string; name?: string }) => (a.name ? { Email: a.email, Name: a.name } : { Email: a.email })

export function createMailjetAdapter(opts: { apiKey: string; secretKey: string; fetch?: FetchLike }): EmailProviderAdapter {
  const fetchFn = opts.fetch ?? fetch
  const basic = Buffer.from(`${opts.apiKey}:${opts.secretKey}`).toString('base64')
  const secrets = [opts.apiKey, opts.secretKey, basic]
  return {
    name: 'mailjet',
    capabilities: PROVIDER_CAPABILITIES.mailjet,
    async send(msg: NormalizedEmail, ctx) {
      const m: Record<string, unknown> = {
        From: pascal(msg.from),
        To: msg.to.map(pascal),
        Subject: msg.subject,
        TextPart: msg.text,
      }
      if (msg.html) m.HTMLPart = msg.html
      if (msg.cc.length) m.Cc = msg.cc.map(pascal)
      if (msg.bcc.length) m.Bcc = msg.bcc.map(pascal)
      if (msg.replyTo) m.ReplyTo = pascal(msg.replyTo)
      if (msg.idempotencyKey) m.CustomID = msg.idempotencyKey
      if (msg.attachments.length) {
        m.Attachments = msg.attachments.map((a) => ({ ContentType: a.contentType ?? 'application/octet-stream', Filename: a.filename, Base64Content: toBase64(a.content) }))
      }

      const res = await doFetch(fetchFn, MAILJET_URL, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/json' },
        body: JSON.stringify({ Messages: [m] }),
      }, ctx.signal, secrets)

      const { text, json } = await readBody(res, secrets)
      const first = json?.Messages?.[0]
      if (res.ok && first?.Status === 'success') {
        const id = first?.To?.[0]?.MessageUUID ?? first?.To?.[0]?.MessageID
        return { messageId: id != null ? String(id) : undefined }
      }

      const errorText: string = Array.isArray(first?.Errors)
        ? first.Errors.map((e: any) => `${e?.ErrorMessage ?? ''}`).join('; ')
        : typeof json?.ErrorMessage === 'string' ? json.ErrorMessage : text
      const detail = sanitizeDetail(`${res.status} ${errorText}`, secrets)
      const status = res.status
      if (status === 401 || status === 403) throw new EmailProviderError('PROVIDER_AUTH', 'config', detail, status)
      if (status === 429) throw new EmailProviderError('RATE_LIMITED', 'retryable', detail, status, parseRetryAfter(res.headers.get('retry-after')))
      if (status >= 500) throw genericStatusError(status, errorText, secrets)
      // 400 o 200 con Status distinto de success.
      if (/sender|from|sender.*not.*validated/i.test(errorText)) throw new EmailProviderError('SENDER_NOT_VERIFIED', 'config', detail, status)
      throw new EmailProviderError('PROVIDER_REJECTED', 'permanent', detail, status)
    },
  }
}
