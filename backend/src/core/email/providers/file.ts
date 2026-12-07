import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { EmailProviderError, sanitizeDetail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import { formatAddress } from '../address.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'

/**
 * Modo prueba local: escribe <dir>/<fecha>-<uuid>.{html,txt,json}. El .json lleva metadatos
 * y nombres de adjuntos (no su contenido). Solo para desarrollo: guarda los destinatarios reales.
 */
export function createFileAdapter(opts: { dir: string }): EmailProviderAdapter {
  return {
    name: 'file',
    capabilities: PROVIDER_CAPABILITIES.file,
    async send(msg: NormalizedEmail) {
      const uuid = randomUUID()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const base = path.join(opts.dir, `${stamp}-${uuid}`)
      try {
        await mkdir(opts.dir, { recursive: true })
        const meta = {
          from: formatAddress(msg.from),
          to: msg.to.map(formatAddress),
          cc: msg.cc.map(formatAddress),
          bcc: msg.bcc.map(formatAddress),
          replyTo: msg.replyTo ? formatAddress(msg.replyTo) : undefined,
          subject: msg.subject,
          tags: msg.tags,
          idempotencyKey: msg.idempotencyKey,
          attachments: msg.attachments.map((a) => ({ filename: a.filename, bytes: a.content.length, contentType: a.contentType })),
        }
        if (msg.html) await writeFile(`${base}.html`, msg.html, 'utf8')
        await writeFile(`${base}.txt`, msg.text, 'utf8')
        await writeFile(`${base}.json`, JSON.stringify(meta, null, 2), 'utf8')
      } catch (err) {
        throw new EmailProviderError('UNKNOWN', 'retryable', sanitizeDetail((err as Error)?.message ?? 'error de disco'))
      }
      return { messageId: `file-${uuid}` }
    },
  }
}
