import { maskEmail, messageFor, EmailProviderError, sanitizeDetail } from './errors.js'
import { buildStatus, PROVIDER_CAPABILITIES, type EmailConfig } from './config.js'
import { computeDelay, isRetryable } from './retry.js'
import { validateMessage } from './validate.js'
import { escapeHtml } from './html.js'
import { createBrevoAdapter } from './providers/brevo.js'
import { createResendAdapter } from './providers/resend.js'
import { createMailjetAdapter } from './providers/mailjet.js'
import { createSmtpAdapter } from './providers/smtp.js'
import { createConsoleAdapter } from './providers/console.js'
import { createFileAdapter } from './providers/file.js'
import type {
  EmailAddress, EmailFailure, EmailMessage, EmailProviderAdapter, EmailProviderName, EmailStatus,
  NormalizedEmail, ProviderCapabilities, SendEmailOptions, SendEmailResult,
} from './types.js'

export interface EmailService {
  send(msg: EmailMessage, opts?: SendEmailOptions): Promise<SendEmailResult>
  status(): EmailStatus
  capabilities(): ProviderCapabilities | null
}

export interface EmailServiceDeps {
  config: EmailConfig
  adapters?: { primary: EmailProviderAdapter | null; fallback?: EmailProviderAdapter | null }
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
  logger?: Pick<Console, 'info' | 'warn' | 'error'>
}

const DEDUPE_TTL_MS = 10 * 60 * 1000
const DEDUPE_MAX = 500
const DEFAULT_DEADLINE_MS = 45_000

export function createAdapter(name: EmailProviderName, config: EmailConfig, fetchFn?: typeof fetch): EmailProviderAdapter | null {
  const c = config.creds
  switch (name) {
    case 'brevo': return c.brevoApiKey ? createBrevoAdapter({ apiKey: c.brevoApiKey, fetch: fetchFn }) : null
    case 'resend': return c.resendApiKey ? createResendAdapter({ apiKey: c.resendApiKey, fetch: fetchFn }) : null
    case 'mailjet': return c.mailjetApiKey && c.mailjetSecretKey ? createMailjetAdapter({ apiKey: c.mailjetApiKey, secretKey: c.mailjetSecretKey, fetch: fetchFn }) : null
    case 'smtp': return c.smtp ? createSmtpAdapter({ ...c.smtp, onRender: config.onRender }) : null
    case 'console': return createConsoleAdapter()
    case 'file': return createFileAdapter({ dir: config.fileDir })
  }
}

function failure(code: EmailFailure['code'], kind: EmailFailure['kind'], provider?: EmailProviderName, detail?: string): EmailFailure {
  return { code, kind, message: messageFor(code), ...(provider ? { provider } : {}), ...(detail ? { detail } : {}) }
}

/** Convierte cualquier excepción en un error clasificado. */
function classify(err: unknown, provider: EmailProviderName, secrets: Array<string | undefined> = []): EmailFailure {
  if (err instanceof EmailProviderError) {
    return {
      code: err.code, kind: err.kind, message: messageFor(err.code), provider,
      ...(err.providerStatus !== undefined ? { providerStatus: err.providerStatus } : {}),
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      ...(err.detail ? { detail: err.detail } : {}),
    }
  }
  const e = err as { name?: string; message?: string }
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return failure('TIMEOUT', 'retryable', provider, 'la petición venció')
  return failure('UNKNOWN', 'retryable', provider, sanitizeDetail(`${e?.name ?? 'Error'}: ${e?.message ?? ''}`, secrets))
}

function maskList(addrs: EmailAddress[]): string {
  if (addrs.length === 0) return '-'
  const first = maskEmail(addrs[0].email)
  return addrs.length > 1 ? `${first},+${addrs.length - 1}` : first
}

export function createEmailService(deps: EmailServiceDeps): EmailService {
  const { config } = deps
  const logger = deps.logger ?? console
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = deps.now ?? (() => Date.now())
  const random = deps.random ?? Math.random
  const cr = config.creds
  const secrets = [cr.brevoApiKey, cr.resendApiKey, cr.mailjetApiKey, cr.mailjetSecretKey, cr.smtp?.pass]

  const primary = deps.adapters
    ? deps.adapters.primary
    : config.configured && config.provider ? createAdapter(config.provider, config, deps.fetch) : null
  const fallbackAdapter = deps.adapters
    ? deps.adapters.fallback ?? null
    : config.fallback ? createAdapter(config.fallback, config, deps.fetch) : null

  type Entry = { promise?: Promise<SendEmailResult>; result?: Extract<SendEmailResult, { ok: true }>; expiresAt: number }
  const dedupe = new Map<string, Entry>()

  function pruneDedupe() {
    const t = now()
    for (const [k, v] of dedupe) if (v.expiresAt <= t) dedupe.delete(k)
    while (dedupe.size > DEDUPE_MAX) {
      const oldest = dedupe.keys().next().value
      if (oldest === undefined) break
      dedupe.delete(oldest)
    }
  }

  /** Un intento con timeout garantizado (aunque el adaptador ignore la señal). */
  async function attemptOnce(adapter: EmailProviderAdapter, msg: NormalizedEmail, timeoutMs: number, userSignal?: AbortSignal) {
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const onUserAbort = () => ac.abort()
    if (userSignal) {
      if (userSignal.aborted) ac.abort()
      else userSignal.addEventListener('abort', onUserAbort, { once: true })
    }
    const aborted = new Promise<never>((_, reject) => {
      timer = setTimeout(() => ac.abort(), timeoutMs)
      ac.signal.addEventListener('abort', () => reject(new EmailProviderError('TIMEOUT', 'retryable', 'la petición venció o fue cancelada')), { once: true })
    })
    aborted.catch(() => { /* evita unhandledRejection si gana el envío */ })
    try {
      return await Promise.race([adapter.send(msg, { signal: ac.signal }), aborted])
    } finally {
      if (timer) clearTimeout(timer)
      userSignal?.removeEventListener('abort', onUserAbort)
    }
  }

  type Outcome = { ok: true; messageId?: string; attempts: number } | { ok: false; error: EmailFailure; attempts: number }

  async function runAdapter(
    adapter: EmailProviderAdapter, msg: NormalizedEmail, maxAttempts: number,
    timeoutMs: number, startedAt: number, deadlineMs: number, signal?: AbortSignal,
  ): Promise<Outcome> {
    let attempts = 0
    let last: EmailFailure = failure('TIMEOUT', 'retryable', adapter.name, 'se agotó el tiempo total')
    for (let n = 1; n <= maxAttempts; n++) {
      const remaining = deadlineMs - (now() - startedAt)
      if (remaining <= 0) break
      attempts++
      try {
        const r = await attemptOnce(adapter, msg, Math.min(timeoutMs, remaining), signal)
        return { ok: true, messageId: r?.messageId, attempts }
      } catch (err) {
        last = classify(err, adapter.name, secrets)
      }
      if (signal?.aborted) break
      if (!isRetryable(last, adapter.capabilities.idempotency)) break
      if (n === maxAttempts) break
      const delay = computeDelay(n, last.retryAfterMs, random)
      if (now() - startedAt + delay >= deadlineMs) break
      await sleep(delay)
    }
    return { ok: false, error: last, attempts }
  }

  function redirect(msg: NormalizedEmail, to: string): { msg: NormalizedEmail; originals: string[] } {
    const originals = [...msg.to, ...msg.cc, ...msg.bcc].map((a) => maskEmail(a.email))
    const note = `Destinatarios originales (modo prueba): ${originals.join(', ')}`
    return {
      originals,
      msg: {
        ...msg,
        to: [{ email: to }], cc: [], bcc: [],
        subject: `[PRUEBA] ${msg.subject}`.slice(0, 200),
        text: `${msg.text}\n\n${note}`,
        ...(msg.html ? { html: `${msg.html}<p style="font-size:12px;color:#999">${escapeHtml(note)}</p>` } : {}),
      },
    }
  }

  async function doSend(msg: EmailMessage, opts: SendEmailOptions): Promise<SendEmailResult> {
    const startedAt = now()
    const elapsed = () => now() - startedAt
    const category = String(msg?.category ?? 'unknown')
    const logFail = (r: Extract<SendEmailResult, { ok: false }>) => {
      logger.warn(`[email] fail cat=${category} prov=${r.provider ?? '-'} code=${r.error.code} kind=${r.error.kind} att=${r.attempts} ms=${r.durationMs}${r.error.detail ? ` detail="${r.error.detail}"` : ''}`)
      return r
    }
    const bad = (error: EmailFailure, provider: EmailProviderName | null = null): SendEmailResult =>
      logFail({ ok: false, provider, error, attempts: 0, durationMs: elapsed(), fallbackUsed: false })

    if (!primary || !config.configured || !config.from) {
      const code = config.provider ? 'CONFIG_INVALID' : 'EMAIL_DISABLED'
      return bad(failure(code, 'config', config.provider ?? undefined), config.provider)
    }

    const v = validateMessage(msg, primary.capabilities, { from: config.from, defaultReplyTo: config.replyTo })
    if (!v.ok) return bad({ ...v.failure, provider: primary.name }, primary.name)

    let normalized = v.value
    let redirectedTo: string[] | undefined
    if (config.redirectTo) {
      const r = redirect(normalized, config.redirectTo)
      normalized = r.msg
      redirectedTo = [maskEmail(config.redirectTo)]
    }

    const maxAttempts = Math.min(5, Math.max(1, opts.maxAttempts ?? config.maxAttempts))
    const timeoutMs = opts.timeoutMs ?? config.timeoutMs
    const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS

    let attempts = 0
    let fallbackUsed = false
    let usedProvider: EmailProviderName = primary.name

    const p = await runAdapter(primary, normalized, maxAttempts, timeoutMs, startedAt, deadlineMs, opts.signal)
    attempts += p.attempts
    let outcome: Outcome = p

    if (!p.ok) {
      const e = p.error
      const mayFallback =
        opts.allowFallback !== false && fallbackAdapter && config.fallbackFrom &&
        e.kind === 'retryable' && e.code !== 'UNKNOWN' &&
        !(e.code === 'TIMEOUT' && !primary.capabilities.idempotency) &&
        !opts.signal?.aborted
      if (mayFallback && fallbackAdapter && config.fallbackFrom) {
        const fv = validateMessage(msg, fallbackAdapter.capabilities, { from: config.fallbackFrom, defaultReplyTo: config.replyTo })
        if (fv.ok) {
          let fmsg = fv.value
          if (config.redirectTo) fmsg = redirect(fmsg, config.redirectTo).msg
          const f = await runAdapter(fallbackAdapter, fmsg, Math.min(2, maxAttempts), timeoutMs, startedAt, deadlineMs, opts.signal)
          attempts += f.attempts
          fallbackUsed = true
          usedProvider = fallbackAdapter.name
          outcome = f
          // Si el respaldo no llegó a intentar nada, se conserva el error del principal.
          if (!f.ok && f.attempts === 0) { outcome = p; fallbackUsed = false; usedProvider = primary.name }
        }
      }
    }

    if (outcome.ok) {
      const res: SendEmailResult = {
        ok: true, provider: usedProvider, messageId: outcome.messageId, attempts,
        durationMs: elapsed(), fallbackUsed, deduped: false,
        ...(redirectedTo ? { redirectedTo } : {}),
      }
      logger.info(`[email] ok cat=${category} prov=${usedProvider} to=${maskList(normalized.to)} att=${normalized.attachments.length} ms=${res.durationMs} id=${outcome.messageId ?? '-'} fb=${fallbackUsed ? 1 : 0}`)
      return res
    }
    return logFail({ ok: false, provider: usedProvider, error: outcome.error, attempts, durationMs: elapsed(), fallbackUsed })
  }

  async function send(msg: EmailMessage, opts: SendEmailOptions = {}): Promise<SendEmailResult> {
    const started = now()
    try {
      const key = typeof msg?.idempotencyKey === 'string' ? msg.idempotencyKey : undefined
      if (!key) return await doSend(msg, opts)
      pruneDedupe()
      const existing = dedupe.get(key)
      if (existing && existing.expiresAt > now()) {
        if (existing.result) return { ...existing.result, deduped: true }
        if (existing.promise) {
          const r = await existing.promise
          return r.ok ? { ...r, deduped: true } : r
        }
      }
      const entry: Entry = { expiresAt: now() + DEDUPE_TTL_MS }
      const promise = doSend(msg, opts)
      entry.promise = promise
      dedupe.set(key, entry)
      const r = await promise
      if (r.ok) { entry.result = r; entry.promise = undefined } else if (dedupe.get(key) === entry) dedupe.delete(key)
      return r
    } catch (err) {
      // Defensa: sendEmail NUNCA rechaza.
      const error = classify(err, primary?.name ?? 'console', secrets)
      logger.error(`[email] fail cat=${String(msg?.category)} code=${error.code} (excepción inesperada) detail="${error.detail ?? ''}"`)
      return { ok: false, provider: primary?.name ?? null, error, attempts: 0, durationMs: now() - started, fallbackUsed: false }
    }
  }

  return {
    send,
    status: () => buildStatus(config),
    capabilities: () => (primary ? primary.capabilities : config.provider ? PROVIDER_CAPABILITIES[config.provider] : null),
  }
}

