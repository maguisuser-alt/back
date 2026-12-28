/**
 * POST /api/sheets/send-email
 * Envía por correo una tabla de la Base de datos (completa o con un filtro
 * aplicado) como Excel adjunto. El archivo lo arma la app (el mismo que se
 * descarga), así el destinatario recibe exactamente lo que se ve filtrado.
 *
 * Body: { base64, fileName, mimetype, to, sheetName, modeLabel?, rowCount?, filters?, note?, companyId? (solo root) }
 * Permisos: "Descargar y enviar documentos" (dataExport) y "Enviar por correo" (sendCorreo).
 * Límite: MAX_EMAILS_PER_HOUR envíos por usuario y hora.
 */
import type { Request, RequestHandler, Response } from 'express'
import { getEmailCapabilities, sendEmail } from '../../../core/email/index.js'
import type { SendEmailResult } from '../../../core/email/index.js'
import { httpStatusForSend } from '../../../core/email/errors.js'
import { parseRecipients } from '../lib/email-recipients.js'
import { featureDisabledBody, isFeatureEnabledForSession } from '../lib/feature-guard.js'
import type { FeatureKey } from '../lib/features.js'
import { validateFilePayload } from '../lib/send-file.js'
import { tableExportTemplate } from '../lib/email-templates/table-export.js'
import { SEND_OPTIONS } from '../lib/email.js'

export const MAX_EMAILS_PER_HOUR = 30
const MAX_FILTERS = 12
const MAX_TEXT = 200

export interface SheetEmailDeps {
  featureEnabled?: (req: Request, companyId: string, feature: FeatureKey) => Promise<boolean>
  send?: (msg: Parameters<typeof sendEmail>[0]) => Promise<SendEmailResult>
  log?: (companyId: string, detail: string, meta: Record<string, unknown>) => Promise<void> | void
  maxAttachmentBytes?: () => number
  now?: () => number
}

const MESSAGES: Partial<Record<FeatureKey, string>> = {
  dataExport: 'Tu cargo no tiene permiso para descargar ni enviar documentos y reportes.',
  sendCorreo: 'Tu cargo no tiene habilitado el envío por correo.',
}

const text = (v: unknown, max = MAX_TEXT) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max) : '')

export function createSheetEmailHandler(deps: SheetEmailDeps = {}): RequestHandler {
  const featureEnabled = deps.featureEnabled
    ?? ((req: Request, companyId: string, feature: FeatureKey) => isFeatureEnabledForSession(req.session, companyId, feature))
  const send = deps.send ?? ((msg) => sendEmail(msg, SEND_OPTIONS.manual))
  const maxBytes = deps.maxAttachmentBytes ?? (() => getEmailCapabilities()?.maxAttachmentBytes ?? 10 * 1024 * 1024)
  const now = deps.now ?? Date.now
  // Envíos recientes por usuario (ventana de 1 hora). En memoria: basta para frenar abusos.
  const recent = new Map<string, number[]>()

  return async (req: Request, res: Response) => {
    const session = req.session
    if (!session) { res.status(401).json({ message: 'No autorizado.', code: 'TOKEN_MISSING' }); return }
    const isRoot = session.role === 'root'
    const body = (req.body ?? {}) as Record<string, unknown>
    const companyId = isRoot ? String(body.companyId ?? '').trim() : String(session.companyId ?? '').trim()
    if (!companyId || companyId === 'root') {
      res.status(400).json({ code: 'INVALID_BODY', message: 'No fue posible identificar la empresa.' }); return
    }

    const file = validateFilePayload(body)
    if (!file.ok) {
      const message = file.code === 'FILE_TOO_LARGE' ? 'El archivo supera el máximo de 10 MB.' : file.message
      res.status(file.status).json({ code: file.code, message }); return
    }
    if (!/\.(xlsx|csv)$/i.test(file.fileName)) {
      res.status(415).json({ code: 'UNSUPPORTED_FILE', message: 'Solo se pueden enviar tablas en Excel (.xlsx) o CSV (.csv).' }); return
    }
    if (file.size > maxBytes()) {
      res.status(413).json({ code: 'FILE_TOO_LARGE', message: 'El archivo es demasiado grande para enviarlo por correo. Aplica un filtro para enviar menos filas.' }); return
    }
    const recipients = parseRecipients(body.to)
    if (!recipients.ok) {
      res.status(400).json({ code: recipients.code, message: recipients.message, ...(recipients.invalid ? { invalid: recipients.invalid } : {}) }); return
    }

    try {
      if (!isRoot) {
        for (const feature of ['dataExport', 'sendCorreo'] as const) {
          if (!(await featureEnabled(req, companyId, feature))) {
            res.status(403).json(featureDisabledBody(feature, MESSAGES[feature]!)); return
          }
        }
      }

      const actor = `${companyId}:${String(session.uid || session.user || 'desconocido')}`
      const t = now()
      const list = (recent.get(actor) ?? []).filter((x) => t - x < 3_600_000)
      if (list.length >= MAX_EMAILS_PER_HOUR) {
        res.status(429).json({ code: 'RATE_LIMITED', message: `Llegaste al máximo de ${MAX_EMAILS_PER_HOUR} correos por hora. Intenta más tarde.` }); return
      }

      const sheetName = text(body.sheetName, 120) || 'Tabla'
      const filters = (Array.isArray(body.filters) ? body.filters : []).map((f) => text(f)).filter(Boolean).slice(0, MAX_FILTERS)
      const rowCount = Math.max(0, Math.floor(Number(body.rowCount) || 0))
      const rendered = tableExportTemplate({
        sheetName,
        modeLabel: text(body.modeLabel, 40) || 'Todo',
        rowCount,
        fileName: file.fileName,
        filters,
        sentBy: text(session.user, 80) || undefined,
        note: text(body.note, 500) || undefined,
      })
      const to = recipients.list.join(',')
      const sent = await send({
        category: 'tracer.table-export',
        to: recipients.list,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        attachments: [{ filename: file.fileName, content: file.buffer, contentType: file.mimetype }],
        ...(/^[A-Za-z0-9_-]{1,50}$/.test(companyId) ? { tags: { company: companyId } } : {}),
      })
      if (!sent.ok) {
        res.status(httpStatusForSend(sent.error.code, sent.error.kind)).json({ message: sent.error.message, code: sent.error.code }); return
      }
      list.push(t); recent.set(actor, list)
      void deps.log?.(companyId, `Tabla "${sheetName}" (${rowCount} filas) enviada por correo a ${to}`, { sheetName, rowCount, filters, to })
      res.json({ message: `Tabla enviada por correo a ${to}.`, to })
    } catch (err) {
      console.error('[sheets] Error al enviar la tabla por correo:', err instanceof Error ? err.name : 'error')
      res.status(500).json({ message: 'No se pudo enviar el correo.' })
    }
  }
}
