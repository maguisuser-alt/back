import { EmailProviderError, sanitizeDetail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import { formatAddress } from '../address.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'
import { doFetch, genericStatusError, parseRetryAfter, readBody, toBase64, type FetchLike } from './shared.js'

export const RESEND_URL = 'https://api.resend.com/emails'

export function createResendAdapter(opts: { apiKey: string; fetch?: FetchLike }): EmailProviderAdapter {
  const fetchFn = opts.fetch ?? fetch
  const secrets = [opts.apiKey]
  return {
    name: 'resend',
    capabilities: PROVIDER_CAPABILITIES.resend,
    async send(msg: NormalizedEmail, ctx) {
      const body: Record<string, unknown> = {
        from: formatAddress(msg.from),
        to: msg.to.map((a) => a.email),
        subject: msg.subject,
        text: msg.text,
      }
      if (msg.html) body.html = msg.html
      if (msg.cc.length) body.cc = msg.cc.map((a) => a.email)
      if (msg.bcc.length) body.bcc = msg.bcc.map((a) => a.email)
      if (msg.replyTo) body.reply_to = msg.replyTo.email
      if (msg.attachments.length) {
        body.attachments = msg.attachments.map((a) => ({ filename: a.filename, content: toBase64(a.content), ...(a.contentType ? { content_type: a.contentType } : {}) }))
      }
      const tags = Object.entries(msg.tags).map(([name, value]) => ({ name, value }))
      if (tags.length) body.tags = tags

      const headers: Record<string, string> = { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' }
      if (msg.idempotencyKey) headers['idempotency-key'] = msg.idempotencyKey

      const res = await doFetch(fetchFn, RESEND_URL, { method: 'POST', headers, body: JSON.stringify(body) }, ctx.signal, secrets)

      if (res.ok) {
        const { json } = await readBody(res, secrets)
        return { messageId: typeof json?.id === 'string' ? json.id : undefined }
      }

      const { text, json } = await readBody(res, secrets)
      const apiMsg = typeof json?.message === 'string' ? json.message : text
      const detail = sanitizeDetail(`${res.status} ${apiMsg}`, secrets)
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'))
      const status = res.status
      const rawAll = `${text} ${apiMsg}`
      if (status === 401) throw new EmailProviderError('PROVIDER_AUTH', 'config', detail, status)
      if ((status === 403 || status === 422) && /domain|testing emails|verify/i.test(apiMsg)) {
        throw new EmailProviderError('SENDER_NOT_VERIFIED', 'config', detail, status)
      }
      if (status === 403) throw new EmailProviderError('PROVIDER_AUTH', 'config', detail, status)
      if (status === 409) throw new EmailProviderError('PROVIDER_REJECTED', 'permanent', detail, status)
      if (status === 429) {
        if (/daily_quota|monthly_quota/i.test(rawAll)) throw new EmailProviderError('QUOTA_EXCEEDED', 'retryable', detail, status)
        throw new EmailProviderError('RATE_LIMITED', 'retryable', detail, status, retryAfterMs)
      }
      throw genericStatusError(status, apiMsg, secrets, retryAfterMs)
    },
  }
}
