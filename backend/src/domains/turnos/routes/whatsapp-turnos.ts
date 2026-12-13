/**
 * Rutas de WhatsApp Web (Baileys, vía QR) para el módulo de TURNOS.
 *
 * Instancia SEPARADA de la de trazabilidad: cada empresa vincula su propio
 * WhatsApp para notificaciones de turnos, asistencia y recordatorios.
 *
 * Solo se montan si ENABLE_WHATSAPP_TURNOS=true.
 *
 *  - GET  /api/whatsapp-turnos/status  → estado de conexión
 *  - GET  /api/whatsapp-turnos/qr      → QR (image/png o data URL)
 *  - POST /api/whatsapp-turnos/start   → inicia la conexión
 *  - POST /api/whatsapp-turnos/pairing-code → genera código de vinculación por número
 *  - POST /api/whatsapp-turnos/logout  → cierra sesión y borra credenciales
 *  - POST /api/whatsapp-turnos/send-text    → envía texto a un número/grupo
 *  - POST /api/whatsapp-turnos/send-list    → envía mensaje de opción múltiple (lista)
 *  - POST /api/whatsapp-turnos/send-buttons → envía mensaje con botones
 */

import { Router, type Request } from 'express'
import {
  startWhatsAppTurnos, getStatus, getQrDataUrl, requestPairingCode, sendText, sendListMessage,
  sendButtonsMessage, sendImage, sendAlbum, sendDocument, sendAudio,
  listGroups, clearSession, toJid, isWhatsAppTurnosEnabled,
} from '../lib/whatsapp-turnos.js'
import { sendTemplate, interpolate, type SendableTemplate, type TemplateKey, type TemplateVars } from '../lib/whatsapp-templates.js'
import { DEFAULT_CONFIG } from './whatsapp-config.js'
import { sanitizeCustom } from '../lib/whatsapp-custom.js'
import { getDb } from '../lib/mongodb.js'
import { readDatabase } from '../lib/database.js'
import { isInternalCall } from '../middleware/whatsapp-access.js'
import { isTurnRequestsEnabled } from '../../../core/config.js'
import { countWhatsAppPending } from '../lib/turn-request-notify.js'
import { mongoTurnRequestRepo } from '../lib/turn-requests-mongo.js'
import { runWhatsAppDispatch, loadActor } from '../lib/turn-request-runtime.js'
import { buildTurnTemplateVars } from '../lib/turn-request-notify.js'
import { buildPublicUrl } from '../lib/turn-request-token.js'
import { canManageTurnRequests } from '../lib/turn-requests.js'
import { whatsappSender } from '../lib/turn-request-runtime.js'
import { isWhatsAppRelay } from '../../../whatsapp/relay.js'

/**
 * ¿La llamada puede operar sobre un turno de `turnCompanyId`? Las llamadas internas y el root pueden con
 * cualquiera; el resto solo con turnos de su propia empresa (antes cualquier JWT válido leía y enviaba
 * mensajes de turnos de OTRAS empresas: IDOR, hallazgo N1).
 */
export function canUseTurnOf(req: Request, turnCompanyId: string): boolean {
  if (isInternalCall(req)) return true
  const user = req.authUser
  if (!user) return false
  return user.role === 'root' || user.companyId === turnCompanyId
}

/** Construye las variables dinámicas (nombre, cargo, fecha...) de un turno. */
function buildTurnVars(turn: any, worker: any, location: any): TemplateVars {
  const mapa = location?.latitud && location?.longitud
    ? `https://maps.google.com/?q=${location.latitud},${location.longitud}`
    : (location?.direccion ?? '')
  const base = (process.env.APP_PUBLIC_URL ?? '').replace(/\/+$/, '')
  const link = base ? `${base}/dashboard/asignacion-turnos` : 'Consulta la app de Ommex Turnos.'
  const horario = turn.horaFin ? `${turn.hora} - ${turn.horaFin}` : turn.hora
  return {
    nombre: worker?.nombreCompleto,
    cargo: worker?.cargo,
    fecha: turn.fecha,
    hora: horario,
    ubicacion: turn.locationNombre ?? location?.nombre ?? '',
    mapa,
    link,
  }
}

export const whatsappTurnosRouter = Router()

/**
 * ¿Puede leer la plantilla del mensaje de un turno? Llamadas internas y root; admin y supervisor; quien gestiona
 * turnos (canManageTurnRequests: cargo de supervisión o edición en turnos); y quien ya tenía el módulo
 * whatsapp-turnos. Un operativo sin nada de eso no (antes cualquier sesión de la empresa lo leía).
 */
export async function canReadTurnTemplate(req: Request): Promise<boolean> {
  if (isInternalCall(req)) return true
  const user = req.authUser
  if (!user) return false
  if (user.role === 'root' || user.role === 'admin' || user.role === 'supervisor') return true
  try {
    const actor = await loadActor(user.userId, user.companyId)
    if (!actor) return false
    const lvl = actor.levels?.['whatsapp-turnos']
    return canManageTurnRequests(actor, actor.levels) || Boolean(lvl && lvl !== 'none')
  } catch { return false }
}

const VALID_TEMPLATES: TemplateKey[] = ['turno_confirmacion', 'turno_recordatorio', 'clase_recordatorio']

/**
 * Usuario dueño de la sesión de WhatsApp. La vinculación es POR USUARIO dentro
 * de la compañía, así que el `userId` viaja en body o query (los frontends lo
 * envían desde la sesión activa). Si no viene, se conserva la sesión a nivel
 * compañía (compatibilidad).
 */
function reqUserId(req: { body?: any; query?: any }): string | undefined {
  return (req.body?.userId as string) || (req.query.userId as string) || undefined
}

/**
 * POST /api/whatsapp-turnos/turn-requests/dispatch  (INTERNO)
 * Lo usa el servidor de respaldo para "despertar" al principal y pedirle que despache el WhatsApp de las
 * solicitudes de turno. Solo acepta la cabecera X-Ommex-Internal; un JWT de usuario NO basta.
 * Responde 202 al instante y despacha en segundo plano.
 */
whatsappTurnosRouter.post('/turn-requests/dispatch', async (req, res) => {
  if (!isInternalCall(req)) { res.status(403).json({ code: 'FORBIDDEN', message: 'Solo para llamadas internas.' }); return }
  if (!isTurnRequestsEnabled()) { res.status(202).json({ queued: 0 }); return }
  try {
    const queued = await countWhatsAppPending({ repo: mongoTurnRequestRepo }, Date.now())
    res.status(202).json({ queued })
    if (queued > 0) setImmediate(() => { void runWhatsAppDispatch().catch(() => {}) })
  } catch {
    res.status(202).json({ queued: 0 })
  }
})

/**
 * Estado del WhatsApp "a nivel empresa" para el envío de solicitudes de turno.
 * Responde con la MISMA lógica del despachador (whatsappSender): sesión del usuario que envía si está abierta;
 * si no, la de la empresa; si ninguna, no saldría. En el servidor de respaldo (relay) toda la ruta se reenvía
 * al principal, que es quien despacha, así que la respuesta ya es la del principal.
 * Solo admin/supervisor (y root/llamadas internas). Sin datos sensibles: no devuelve números.
 */
export function companyWhatsAppStatus(companyId: string, userId: string | undefined, env: { requestsEnabled: boolean; whatsappEnabled: boolean }) {
  const sender = env.whatsappEnabled ? whatsappSender(companyId, userId ?? '') : null
  const via = sender === null ? null : sender === undefined ? 'company' : 'user'
  const base = env.whatsappEnabled ? getStatus(companyId, undefined) : null
  return {
    scope: 'company' as const,
    canSend: env.requestsEnabled && env.whatsappEnabled && sender !== null,
    via,
    userSession: env.whatsappEnabled && userId ? getStatus(companyId, userId).status : 'disconnected',
    companySession: base ? base.status : 'disconnected',
    whatsappEnabled: env.whatsappEnabled,
    requestsEnabled: env.requestsEnabled,
    relay: isWhatsAppRelay(),
  }
}

whatsappTurnosRouter.get('/status', (req, res) => {
  if (req.query.scope === 'company') {
    const user = req.authUser
    const internal = isInternalCall(req)
    if (!internal && (!user || !['admin', 'supervisor', 'root'].includes(user.role))) {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Solo administradores y supervisores pueden consultar este estado.' })
      return
    }
    const companyId = user && user.role !== 'root' ? user.companyId : ((req.query.companyId as string) || user?.companyId)
    if (!companyId) { res.status(400).json({ code: 'INVALID_QUERY', message: 'companyId es requerido.' }); return }
    res.json(companyWhatsAppStatus(companyId, user?.userId, { requestsEnabled: isTurnRequestsEnabled(), whatsappEnabled: isWhatsAppTurnosEnabled() }))
    return
  }
  const companyId = (req.query.companyId as string) || undefined
  res.json(getStatus(companyId, reqUserId(req)))
})

whatsappTurnosRouter.post('/start', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  const resumeOnly = req.body?.resumeOnly === true
  try {
    await startWhatsAppTurnos(companyId, userId, { onlyIfLinked: resumeOnly })
    res.json(getStatus(companyId, userId))
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo iniciar WhatsApp de Turnos.' })
  }
})

whatsappTurnosRouter.get('/qr', async (req, res) => {
  const companyId = (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  try {
    const st = getStatus(companyId, userId)
    if (st.status === 'disconnected') await startWhatsAppTurnos(companyId, userId)

    const dataUrl = getQrDataUrl(companyId, userId)
    if (!dataUrl) {
      res.status(202).json({ message: 'QR aún no disponible. Reintenta en 1-2 segundos.', status: getStatus(companyId, userId).status })
      return
    }
    if ((req.query.format as string) === 'json') {
      res.json({ qr: dataUrl, status: getStatus(companyId, userId).status })
      return
    }
    const base64 = dataUrl.split(',')[1]
    const buf = Buffer.from(base64, 'base64')
    res.set('Content-Type', 'image/png').send(buf)
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo obtener el QR.' })
  }
})

/**
 * Genera un código de vinculación (pairing code) para vincular por número.
 * Alternativa al QR: el código se ingresa en el teléfono desde
 * WhatsApp → Dispositivos vinculados → Vincular con número de teléfono.
 */
whatsappTurnosRouter.post('/pairing-code', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  const phoneNumber = (req.body?.phoneNumber as string) || ''
  if (!phoneNumber) { res.status(400).json({ message: 'Debes enviar "phoneNumber" en formato internacional (p. ej. 573001234567).' }); return }
  try {
    const code = await requestPairingCode(companyId, userId, phoneNumber)
    res.json({ pairingCode: code, status: getStatus(companyId, userId).status })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo generar el código de vinculación.' })
  }
})

whatsappTurnosRouter.post('/send-text', async (req, res) => {
  const { to, text, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido (número o JID de grupo).' }); return }
  if (!text) { res.status(400).json({ message: 'Debes enviar "text".' }); return }

  try {
    const result = await sendText(to, text, companyId, userId)
    res.json({ message: 'Mensaje enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el mensaje.' })
  }
})

whatsappTurnosRouter.post('/send-image', async (req, res) => {
  const { to, imageUrl, base64, caption, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!imageUrl && !base64) { res.status(400).json({ message: 'Debes enviar "imageUrl" o "base64".' }); return }
  try {
    const image: Buffer | string = base64
      ? Buffer.from(base64, 'base64')
      : imageUrl
    const result = await sendImage(to, image, caption, companyId, userId)
    res.json({ message: 'Imagen enviada.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar la imagen.' })
  }
})

whatsappTurnosRouter.post('/send-album', async (req, res) => {
  const { to, images, caption, companyId, captionPosition, nativeAlbum } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!Array.isArray(images) || images.length === 0) {
    res.status(400).json({ message: 'Debes enviar "images" (array).' }); return
  }
  try {
    const items = images.map((it: any) => ({
      image: it.base64 ? Buffer.from(it.base64, 'base64') : it.imageUrl,
      caption: it.caption,
    }))
    const position = captionPosition === 'after' ? 'after' : captionPosition === 'last' ? 'last' : 'first'
    const result = await sendAlbum(to, items, caption, companyId, userId, position, nativeAlbum === true)
    res.json({ message: `Álbum enviado (${result.count} foto(s)).`, id: result.id, count: result.count })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el álbum.' })
  }
})

whatsappTurnosRouter.post('/send-document', async (req, res) => {
  const { to, documentUrl, base64, fileName, caption, mimetype, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!documentUrl && !base64) { res.status(400).json({ message: 'Debes enviar "documentUrl" o "base64".' }); return }
  try {
    const document: Buffer | string = base64 ? Buffer.from(base64, 'base64') : documentUrl
    const result = await sendDocument(to, document, fileName ?? 'archivo', caption, companyId, mimetype, userId)
    res.json({ message: 'Documento enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el documento.' })
  }
})

whatsappTurnosRouter.post('/send-audio', async (req, res) => {
  const { to, audioUrl, base64, mimetype, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!audioUrl && !base64) { res.status(400).json({ message: 'Debes enviar "audioUrl" o "base64".' }); return }
  try {
    const audio: Buffer | string = base64 ? Buffer.from(base64, 'base64') : audioUrl
    const result = await sendAudio(to, audio, companyId, mimetype, userId)
    res.json({ message: 'Audio enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el audio.' })
  }
})

whatsappTurnosRouter.post('/send-list', async (req, res) => {
  const { to, title, buttonText, rows, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!rows || !Array.isArray(rows) || rows.length === 0) {
    res.status(400).json({ message: 'Debes enviar "rows" (array de opciones).' }); return
  }

  try {
    const result = await sendListMessage(to, title ?? '', buttonText ?? 'Seleccionar', rows, companyId, userId)
    res.json({ message: 'Mensaje de opción múltiple enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el mensaje de opción múltiple.' })
  }
})

whatsappTurnosRouter.post('/send-buttons', async (req, res) => {
  const { to, text, buttons, companyId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido.' }); return }
  if (!buttons || !Array.isArray(buttons) || buttons.length === 0) {
    res.status(400).json({ message: 'Debes enviar "buttons" (array de botones).' }); return
  }

  try {
    const result = await sendButtonsMessage(to, text ?? '', buttons, companyId, userId)
    res.json({ message: 'Mensaje con botones enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el mensaje con botones.' })
  }
})

/**
 * POST /api/whatsapp-turnos/send-template
 * Interpola una plantilla configurada en whatsapp_turnos_config y la envía.
 * Body: { companyId, tipo, to, vars }
 *   - tipo: turno_confirmacion | turno_recordatorio | clase_recordatorio
 *   - to:   teléfono del destinatario (se normaliza a 57...)
 *   - vars: { nombre, fecha, hora, ubicacion, materia }
 */
whatsappTurnosRouter.post('/send-template', async (req, res) => {
  const { companyId, tipo, to, vars } = req.body ?? {}
  const userId = reqUserId(req)
  if (!companyId) { res.status(400).json({ message: 'companyId es requerido.' }); return }
  if (!tipo || !VALID_TEMPLATES.includes(tipo)) {
    res.status(400).json({ message: 'tipo inválido. Usa turno_confirmacion, turno_recordatorio o clase_recordatorio.' }); return
  }
  if (!to) { res.status(400).json({ message: 'El destino "to" (teléfono) es requerido.' }); return }

  try {
    const result = await sendTemplate(companyId, tipo as TemplateKey, String(to), (vars ?? {}) as TemplateVars, undefined, userId)
    if (!result.sent) { res.status(409).json({ message: result.reason ?? 'No se pudo enviar.' }); return }
    res.json({ message: 'Mensaje enviado.', id: result.id, text: result.text })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el mensaje.' })
  }
})

/**
 * GET /api/whatsapp-turnos/turn-template?turnId=xxx
 * Devuelve la plantilla (de la empresa o por defecto), las variables dinámicas
 * del turno (nombre, cargo, fecha, etc.) y una vista previa interpolada.
 * Sirve para que el modal muestre y permita editar el mensaje antes de enviar.
 */
whatsappTurnosRouter.get('/turn-template', async (req, res) => {
  const turnId = req.query.turnId as string
  if (!turnId) { res.status(400).json({ message: 'turnId es requerido.' }); return }
  try {
    const db = await readDatabase()
    const turn = db.turns.find((t) => t.id === turnId)
    if (!turn || !canUseTurnOf(req, turn.companyId)) { res.status(404).json({ message: 'Turno no encontrado.' }); return }
    if (!(await canReadTurnTemplate(req))) {
      res.status(403).json({ code: 'FORBIDDEN', message: 'No tienes permisos para ver la plantilla del mensaje.' })
      return
    }
    const worker = turn.assignedToUserId ? db.users.find((u) => u.id === turn.assignedToUserId) : undefined
    const location = turn.locationId ? db.locations.find((l) => l.id === turn.locationId) : undefined

    // Plantilla: la de la empresa si existe, si no la de por defecto.
    let template = DEFAULT_CONFIG.turno_confirmacion.template
    let options = DEFAULT_CONFIG.turno_confirmacion.options
    let custom: ReturnType<typeof sanitizeCustom> = []
    try {
      const mdb = await getDb()
      const doc = await mdb.collection('whatsapp_turnos_config').findOne({ companyId: turn.companyId }) as Record<string, unknown> | null
      const cfg = doc?.turno_confirmacion as { template?: string; options?: { id: string; label: string }[] } | undefined
      if (cfg?.template?.trim()) template = cfg.template
      if (Array.isArray(cfg?.options)) options = cfg.options
      custom = sanitizeCustom(doc?.custom).filter((t) => t.enabled && t.template.trim())
    } catch { /* usa default */ }

    // Enlace de ejemplo para la vista previa (el real se genera al enviar).
    const ejemplo = buildPublicUrl('enlace-de-ejemplo') ?? 'https://app.example/turno/enlace-de-ejemplo'
    // for=request: las MISMAS variables que usa el envío de solicitudes (link = respuesta = enlace de ejemplo).
    // Sin el parámetro se conserva lo de siempre (send-turn-confirmation) y solo se añade `respuesta`.
    const forRequest = req.query.for === 'request'
    const vars: Record<string, string | undefined> = forRequest
      ? buildTurnTemplateVars(turn as never, { worker, location, sender: null, company: { id: turn.companyId, nombre: '' } } as never, ejemplo)
      : { ...buildTurnVars(turn, worker, location), respuesta: ejemplo }
    res.json({
      template,
      vars,
      options,
      // Plantillas que se pueden elegir en el modal: la de confirmación y las propias activas.
      templates: [
        { id: 'turno_confirmacion', name: 'Confirmación de asistencia', template, options },
        ...custom.map((t) => ({ id: `custom:${t.id}`, name: t.name, template: t.template, options: t.options })),
      ],
      preview: interpolate(template, vars as TemplateVars),
      telefono: worker?.telefono ?? '',
      placeholders: ['nombre', 'cargo', 'fecha', 'hora', 'ubicacion', 'mapa', 'link', 'respuesta'],
    })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo cargar la plantilla.' })
  }
})

/**
 * POST /api/whatsapp-turnos/send-turn-confirmation
 * Envía la confirmación de un turno al trabajador asignado usando la plantilla
 * `turno_confirmacion` y los datos reales del turno.
 * Body: { turnId, to?, message? }  (message = plantilla editada opcional)
 */
whatsappTurnosRouter.post('/send-turn-confirmation', async (req, res) => {
  const { turnId, to, message, templateId } = req.body ?? {}
  const userId = reqUserId(req)
  if (!turnId) { res.status(400).json({ message: 'turnId es requerido.' }); return }

  try {
    const db = await readDatabase()
    const turn = db.turns.find((t) => t.id === turnId)
    if (!turn || !canUseTurnOf(req, turn.companyId)) { res.status(404).json({ message: 'Turno no encontrado.' }); return }

    const worker = turn.assignedToUserId
      ? db.users.find((u) => u.id === turn.assignedToUserId)
      : undefined
    if (!worker) { res.status(404).json({ message: 'El turno no tiene trabajador asignado.' }); return }
    // Destino: el número/grupo explícito del request, o el teléfono del empleado.
    const destino = (typeof to === 'string' && to.trim()) ? to.trim() : worker.telefono
    if (!destino) { res.status(409).json({ message: `${worker.nombreCompleto} no tiene teléfono registrado. Indica un número en el modal.` }); return }

    const location = turn.locationId ? db.locations.find((l) => l.id === turn.locationId) : undefined
    const vars = buildTurnVars(turn, worker, location)
    const override = typeof message === 'string' && message.trim() ? message : undefined
    // Plantilla elegida en el modal (sus botones de respuesta); por defecto la confirmación.
    const tipo: SendableTemplate = typeof templateId === 'string' && /^custom:[\w-]{1,40}$/.test(templateId)
      ? templateId as SendableTemplate
      : 'turno_confirmacion'
    const result = await sendTemplate(turn.companyId, tipo, destino, vars, override, userId)
    if (!result.sent) { res.status(409).json({ message: result.reason ?? 'No se pudo enviar.' }); return }
    res.json({ message: 'Confirmación de turno enviada.', id: result.id, text: result.text })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar la confirmación.' })
  }
})

/**
 * POST /api/whatsapp-turnos/send-invitation
 * Envía por WhatsApp una invitación de registro.
 * Body: { companyId, to, nombre?, invitePath | url }
 * Construye un texto con el enlace de registro. No usa plantilla de config
 * (la invitación es un flujo propio), pero reutiliza sendText con normalización.
 */
whatsappTurnosRouter.post('/send-invitation', async (req, res) => {
  const { companyId, to, nombre, url, invitePath } = req.body ?? {}
  const userId = reqUserId(req)
  if (!companyId) { res.status(400).json({ message: 'companyId es requerido.' }); return }
  if (!to) { res.status(400).json({ message: 'El destino "to" (teléfono) es requerido.' }); return }
  const link = url ?? invitePath
  if (!link) { res.status(400).json({ message: 'Debes enviar "url" o "invitePath" con el enlace de registro.' }); return }

  const { normalizePhone } = await import('../lib/whatsapp-templates.js')
  const dest = normalizePhone(String(to))
  if (!dest) { res.status(400).json({ message: 'Teléfono inválido.' }); return }

  const saludo = nombre ? `Hola ${nombre}, ` : 'Hola, '
  const text = `${saludo}te han invitado a registrarte en Ommex. Completa tu registro aquí:\n${link}`

  try {
    const result = await sendText(dest, text, String(companyId), userId)
    res.json({ message: 'Invitación enviada.', id: result.id, text })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar la invitación.' })
  }
})

/**
 * GET /api/whatsapp-turnos/groups?companyId=xxx
 * Lista los grupos (id JID + nombre) de la cuenta conectada.
 */
whatsappTurnosRouter.get('/groups', async (req, res) => {
  const companyId = (req.query.companyId as string) || undefined
  try {
    const groups = await listGroups(companyId, reqUserId(req))
    res.json({ groups })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudieron listar los grupos.' })
  }
})

whatsappTurnosRouter.post('/logout', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  try {
    await clearSession(companyId, userId)
    res.json({ message: 'Sesión cerrada. Escanea el QR para volver a conectar.' })
  } catch (err) {
    res.status(500).json({ message: err instanceof Error ? err.message : 'No se pudo cerrar la sesión.' })
  }
})
