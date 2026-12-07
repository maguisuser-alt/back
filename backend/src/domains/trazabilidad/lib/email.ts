/**
 * Fachada de correo del Tracer. El transporte vive en `core/email`; aquí solo se
 * decide QUÉ se envía (plantilla, adjuntos, clave de idempotencia).
 * `sendOperationEmail` NUNCA rechaza: devuelve un SendEmailResult.
 */
import { createHash } from 'node:crypto'
import { getEmailCapabilities, messageFor, sendEmail } from '../../../core/email/index.js'
import type { EmailAttachment, SendEmailOptions, SendEmailResult } from '../../../core/email/index.js'
import { safeFetch } from './safe-url.js'
import { operationReportTemplate, type OperationEmailData } from './email-templates/operation-report.js'

export type { OperationEmailData } from './email-templates/operation-report.js'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const DOWNLOAD_BUDGET_MS = 20_000
const DEFAULT_ATTACHMENT_BUDGET = 10 * 1024 * 1024

export type OperationEmailCtx = { trigger: 'manual' | 'auto'; companyId?: string }

/** Presupuestos de tiempo por llamador (plan §8.4). */
export const SEND_OPTIONS: Record<'manual' | 'auto', SendEmailOptions> = {
  manual: { maxAttempts: 2, timeoutMs: 8000, deadlineMs: 14000 },
  auto: { maxAttempts: 3, timeoutMs: 15000, deadlineMs: 45000 },
}

/** Lee el cuerpo con tope; devuelve null si lo supera. */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > max) return null
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length > max ? null : buf
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) { await reader.cancel().catch(() => {}); return null }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * Descarga audios y documentos del registro como adjuntos hasta agotar el
 * presupuesto de bytes; lo que no cabe (o falla, o tarda) va como enlace.
 */
export async function collectAttachments(
  op: OperationEmailData,
  budgetBytes: number,
  fetchFn: typeof safeFetch = safeFetch,
): Promise<{ attachments: EmailAttachment[]; links: Array<{ name: string; url: string }> }> {
  const files = (op.photos ?? []).filter(
    (p) => (p.mediaType === 'audio' || p.mediaType === 'document') && p.driveUrl && /^https?:\/\//.test(p.driveUrl),
  )
  const attachments: EmailAttachment[] = []
  const links: Array<{ name: string; url: string }> = []
  const signal = AbortSignal.timeout(DOWNLOAD_BUDGET_MS)
  let remaining = budgetBytes
  for (const f of files) {
    const url = f.driveUrl as string
    const urlName = url.split('/').pop()?.split('?')[0] || ''
    const filename = f.fileName || urlName || (f.mediaType === 'audio' ? 'audio' : 'documento')
    let buf: Buffer | null = null
    try {
      if (!signal.aborted) {
        const r = await fetchFn(url, { signal })
        if (r && r.ok) buf = await readCapped(r, Math.min(MAX_FILE_BYTES, remaining))
      }
    } catch { buf = null }
    if (buf) {
      remaining -= buf.length
      attachments.push({ filename, content: buf, ...(f.mimeType ? { contentType: f.mimeType } : {}) })
    } else {
      links.push({ name: filename, url })
    }
  }
  return { attachments, links }
}

function idempotencyKeyFor(to: string, op: OperationEmailData, ctx: OperationEmailCtx, nowMs = Date.now()): string {
  const code = String(op.trackingCode).replace(/[^A-Za-z0-9_.-]/g, '_')
  if (ctx.trigger === 'auto') {
    return `auto:${code}:${String(op.completedAt ?? 'sin-fecha').replace(/[^A-Za-z0-9_.-]/g, '')}`.slice(0, 128)
  }
  const recipients = to.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).sort().join(',')
  const h = createHash('sha1').update(recipients).digest('hex').slice(0, 12)
  return `manual:${code}:${h}:${Math.floor(nowMs / 120_000)}`.slice(0, 128)
}

/**
 * Envía un registro por correo. `to` admite varias direcciones separadas por comas.
 * Nunca rechaza.
 */
export async function sendOperationEmail(to: string, op: OperationEmailData, ctx: OperationEmailCtx): Promise<SendEmailResult> {
  const started = Date.now()
  try {
    const budget = getEmailCapabilities()?.maxAttachmentBytes ?? DEFAULT_ATTACHMENT_BUDGET
    const { attachments, links } = await collectAttachments(op, budget)
    const rendered = operationReportTemplate({ ...op, attachmentLinks: links })
    const company = ctx.companyId && /^[A-Za-z0-9_-]{1,50}$/.test(ctx.companyId) ? ctx.companyId : undefined
    return await sendEmail(
      {
        category: ctx.trigger === 'auto' ? 'tracer.operation-auto' : 'tracer.operation-report',
        to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        attachments,
        idempotencyKey: idempotencyKeyFor(to, op, ctx),
        ...(company ? { tags: { company } } : {}),
      },
      SEND_OPTIONS[ctx.trigger],
    )
  } catch (err) {
    console.error('[email] error inesperado al preparar el correo del registro:', err instanceof Error ? err.name : 'error')
    return {
      ok: false, provider: null, attempts: 0, durationMs: Date.now() - started, fallbackUsed: false,
      error: { code: 'UNKNOWN', kind: 'retryable', message: messageFor('UNKNOWN') },
    }
  }
}

/**
 * Envío automático en segundo plano (al completar un registro). No devuelve promesa
 * y no puede producir `unhandledRejection`: todo error se registra.
 */
export function sendOperationEmailInBackground(
  to: string,
  op: OperationEmailData,
  ctx: Omit<OperationEmailCtx, 'trigger'> = {},
  send: typeof sendOperationEmail = sendOperationEmail,
): void {
  try {
    void Promise.resolve(send(to, op, { ...ctx, trigger: 'auto' }))
      .then((r) => { if (!r.ok) console.warn('[operations] correo automático no enviado:', r.error.code) })
      .catch(() => console.error('[operations] correo automático: error inesperado'))
  } catch {
    console.error('[operations] correo automático: error inesperado')
  }
}
