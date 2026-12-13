/**
 * POST /trazabilidad/api/whatsapp-web/send-file — envía por WhatsApp un archivo (xlsx/csv/pdf) generado en el navegador.
 *
 * Body: { base64, fileName, mimetype, caption?, to?, companyId? (solo root) }
 *   to omitido → destino configurado de la empresa. Con `to`: uno de los destinos configurados de la empresa
 *   (whatsappDestinations / whatsappTo) o, solo admin/root, un número (7-15 dígitos) o grupo (…@g.us) bien formado.
 * Respuesta 200: { ok: true, messageId, to (enmascarado), fileName, size, deduped? }  (con `async:true` en el
 *   body responde 202 { jobId, state } y el resultado se consulta en GET /jobs/:id, como los demás /send*).
 * Errores: 400 INVALID_BODY | NO_DESTINATION, 403 FEATURE_DISABLED (dataExport | dataWhatsapp) | DESTINATION_NOT_ALLOWED, 409 WHATSAPP_DISCONNECTED,
 *   413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE, 429 RATE_LIMITED (+ Retry-After), 502 WHATSAPP_SEND_FAILED.
 */
import type { Request, RequestHandler, Response } from 'express'
import {
  configuredDestinations, fileDigest, maskDestination, reserveSend, resolveDestination, validateFilePayload,
  type SendAuditStore, MAX_SENDS_PER_HOUR,
} from '../lib/send-file.js'
import { featureDisabledBody, isFeatureEnabledForSession } from '../lib/feature-guard.js'
import type { FeatureKey } from '../lib/features.js'

export type SendFileDeps = {
  store: SendAuditStore
  /** Documento de company_settings (destinos configurados). */
  loadSettings: (companyId: string) => Promise<Record<string, unknown> | null>
  /** Función efectiva para el usuario (empresa + cargo). */
  featureEnabled?: (req: Request, companyId: string, feature: FeatureKey) => Promise<boolean>
  /** true si hay sesión de WhatsApp abierta para ese usuario (este servidor, el otro o el vínculo con turnos). */
  isConnected: (companyId: string, userId: string | undefined) => Promise<boolean>
  send: (args: {
    to: string; buffer: Buffer; fileName: string; mimetype: string; caption?: string
    companyId: string; userId: string | undefined; digest: string
  }) => Promise<{ id: string | null; deduped: boolean }>
  now?: () => Date
}

const FEATURE_MESSAGES: Partial<Record<FeatureKey, string>> = {
  dataWhatsapp: 'Tu cargo no tiene permiso para enviar documentos por WhatsApp.',
  dataExport: 'Tu cargo no tiene permiso para descargar ni enviar documentos y reportes.',
}

export function createSendFileHandler(deps: SendFileDeps): RequestHandler {
  const featureEnabled = deps.featureEnabled
    ?? ((req: Request, companyId: string, feature: FeatureKey) => isFeatureEnabledForSession(req.session, companyId, feature))

  return async (req: Request, res: Response) => {
    const session = req.session
    if (!session) { res.status(401).json({ message: 'No autorizado.', code: 'TOKEN_MISSING' }); return }
    const isRoot = session.role === 'root'
    const isAdmin = isRoot || session.role === 'admin'
    const body = (req.body ?? {}) as Record<string, unknown>

    // La empresa sale de la sesión; solo root puede indicarla.
    const companyId = isRoot ? String(body.companyId ?? '').trim() : String(session.companyId ?? '').trim()
    if (!companyId || companyId === 'root') {
      res.status(400).json({ code: 'INVALID_BODY', message: 'No fue posible identificar la empresa.' }); return
    }

    const file = validateFilePayload(body)
    if (!file.ok) { res.status(file.status).json({ code: file.code, message: file.message }); return }

    try {
      if (!isRoot) {
        for (const feature of ['dataExport', 'dataWhatsapp'] as const) {
          if (!(await featureEnabled(req, companyId, feature))) {
            res.status(403).json(featureDisabledBody(feature, FEATURE_MESSAGES[feature]!)); return
          }
        }
      }

      const dest = resolveDestination(body.to, configuredDestinations(await deps.loadSettings(companyId)), isAdmin)
      if (!dest.ok) { res.status(dest.status).json({ code: dest.code, message: dest.message }); return }

      const waUserId = (typeof body.userId === 'string' && body.userId) || session.user || undefined
      if (!(await deps.isConnected(companyId, waUserId))) {
        res.status(409).json({ code: 'WHATSAPP_DISCONNECTED', message: 'WhatsApp no está conectado. Vincula tu WhatsApp e inténtalo de nuevo.' }); return
      }

      const now = (deps.now ?? (() => new Date()))()
      const actor = String(session.uid || session.user || 'desconocido')
      const reservation = await reserveSend(deps.store, {
        companyId, userId: actor, userName: String(session.user ?? ''), role: String(session.role ?? ''),
        to: maskDestination(dest.to), fileName: file.fileName, mimetype: file.mimetype, size: file.size,
      }, now)
      if (!reservation.ok) {
        res.setHeader('Retry-After', String(reservation.retryAfterSec))
        res.status(429).json({
          code: 'RATE_LIMITED', message: `Alcanzaste el máximo de ${MAX_SENDS_PER_HOUR} archivos por hora. Inténtalo de nuevo más tarde.`,
          details: { retryAfterSeconds: reservation.retryAfterSec },
        })
        return
      }

      const caption = typeof body.caption === 'string' && body.caption.trim() ? body.caption.trim() : undefined
      try {
        const r = await deps.send({
          to: dest.to, buffer: file.buffer, fileName: file.fileName, mimetype: file.mimetype, caption,
          companyId, userId: waUserId, digest: fileDigest(file.buffer),
        })
        await deps.store.finish(reservation.id, { status: r.deduped ? 'deduped' : 'sent', messageId: r.id }).catch(() => undefined)
        res.json({ ok: true, messageId: r.id, to: maskDestination(dest.to), fileName: file.fileName, size: file.size, ...(r.deduped ? { deduped: true } : {}) })
      } catch (err) {
        await deps.store.finish(reservation.id, { status: 'failed' }).catch(() => undefined)
        console.error('[whatsapp-web] Error al enviar archivo:', err instanceof Error ? err.message : err)
        res.status(502).json({ code: 'WHATSAPP_SEND_FAILED', message: 'No se pudo enviar el archivo por WhatsApp. Inténtalo de nuevo.' })
      }
    } catch (err) {
      console.error('[whatsapp-web] send-file:', err instanceof Error ? err.message : err)
      res.status(503).json({ code: 'SETTINGS_UNAVAILABLE', message: 'No se pudo verificar la configuración. Intenta de nuevo.' })
    }
  }
}
