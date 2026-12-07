import { EmailProviderError, sanitizeDetail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'
import { doFetch, genericStatusError, nameOrUndefined, parseRetryAfter, readBody, toBase64, type FetchLike } from './shared.js'

export const BREVO_URL = 'https://api.brevo.com/v3/smtp/email'

export function createBrevoAdapter(opts: { apiKey: string; fetch?: FetchLike }): EmailProviderAdapter {
  const fetchFn = opts.fetch ?? fetch
  const secrets = [opts.apiKey]
  return {
    name: 'brevo',
    capabilities: PROVIDER_CAPABILITIES.brevo,
    async send(msg: NormalizedEmail, ctx) {
      const body: Record<string, unknown> = {
        sender: { name: msg.from.name, email: msg.from.email },
        to: msg.to.map(nameOrUndefined),
        subject: msg.subject,
        textContent: msg.text,
      }
      if (!msg.from.name) body.sender = { email: msg.from.email }
      if (msg.cc.length) body.cc = msg.cc.map(nameOrUndefined)
      if (msg.bcc.length) body.bcc = msg.bcc.map(nameOrUndefined)
      if (msg.replyTo) body.replyTo = nameOrUndefined(msg.replyTo)
      if (msg.html) body.htmlContent = msg.html
      if (msg.attachments.length) body.attachment = msg.attachments.map((a) => ({ name: a.filename, content: toBase64(a.content) }))
      const tags = Object.entries(msg.tags).map(([k, v]) => `${k}:${v}`)
      if (tags.length) body.tags = tags

      const res = await doFetch(fetchFn, BREVO_URL, {
        method: 'POST',
        headers: { 'api-key': opts.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      }, ctx.signal, secrets)

      if (res.status === 200 || res.status === 201 || res.status === 202) {
        const { json } = await readBody(res, secrets)
        return { messageId: typeof json?.messageId === 'string' ? json.messageId : undefined }
      }

      const { text, json } = await readBody(res, secrets)
      const apiMsg = typeof json?.message === 'string' ? json.message : text
      const detail = sanitizeDetail(`${res.status} ${apiMsg}`, secrets)
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after')) ?? parseRetryAfter(res.headers.get('x-sib-ratelimit-reset'))
      const status = res.status
      if (status === 400) {
        if (/sender/i.test(apiMsg)) throw new EmailProviderError('SENDER_NOT_VERIFIED', 'config', detail, status)
        throw new EmailProviderError('PROVIDER_REJECTED', 'permanent', detail, status)
      }
      if (status === 401 || status === 403) throw new EmailProviderError('PROVIDER_AUTH', 'config', detail, status)
      if (status === 402) throw new EmailProviderError('QUOTA_EXCEEDED', 'retryable', detail, status)
      if (status === 429) {
        if (/daily|quota|limit.*(reached|exceeded)/i.test(apiMsg) && !retryAfterMs) {
          throw new EmailProviderError('QUOTA_EXCEEDED', 'retryable', detail, status)
        }
        throw new EmailProviderError('RATE_LIMITED', 'retryable', detail, status, retryAfterMs)
      }
      throw genericStatusError(status, apiMsg, secrets, retryAfterMs)
    },
  }
}
