/**
 * Rutas de WhatsApp Web (Baileys, vía QR). Módulo OPCIONAL y NO oficial.
 *
 * Solo se montan si ENABLE_WHATSAPP_WEB=true. Advertencia: automatizar WhatsApp
 * Web viola los TOS de WhatsApp y el número puede ser baneado.
 *
 *  - GET  /api/whatsapp-web/status  → estado de conexión
 *  - GET  /api/whatsapp-web/qr      → QR (image/png) para escanear
 *  - POST /api/whatsapp-web/start   → inicia la conexión
 *  - POST /api/whatsapp-web/pairing-code → genera código de vinculación por número
 *  - POST /api/whatsapp-web/send    → envía texto o imagen a número o grupo
 *  - POST /api/whatsapp-web/logout  → cierra sesión y borra credenciales
 */

import { Router } from 'express'
import { getDb } from '../lib/mongodb.js'
import {
  startWhatsAppWeb, getStatus, getQrDataUrl, requestPairingCode, sendText, sendImage, sendAlbum, sendImageFromGitHub,
  listGroups, resolveGroupInvite, clearSession, toJid, sendAudio, sendDocument, prefetchImages,
  getStatusShared, openElsewhere, sessionKeyOf, hasOpenSocket, waitForConnection, openSessionKeys,
} from '../lib/whatsapp-web.js'
import { isGitHubConfigured } from '../lib/github-storage.js'
import { createChatQueue } from '../lib/chat-queue.js'
import { createSendFileHandler } from './send-file.js'
import { createMongoSendAuditStore } from '../lib/send-file-store.js'
import { shouldForwardToTurnos } from '../lib/turnos-link.js'
import { routeLine, totalsLine, type SummaryOp } from '../lib/operation-summary.js'
import { buildHeader, groupGeneralItems, productCaption, typeLabel, type Shortfall } from '../lib/wa-message.js'
import { captureResponse, createJobStore, type SendJob } from '../lib/send-jobs.js'
import { getInternalServiceKey } from '../../../core/config.js'
import { sessionPositionFeatures } from '../lib/user-features.js'
import { featureDisabledBody } from '../lib/feature-guard.js'

/** Enviar registros por WhatsApp se puede quitar por cargo (ADR 0015): 403 si el cargo del usuario lo tiene apagado. */
async function denyRegistroWhatsapp(req: import('express').Request, res: import('express').Response): Promise<boolean> {
  if ((await sessionPositionFeatures(req.session))?.sendWhatsapp !== false) return false
  res.status(403).json(featureDisabledBody('sendWhatsapp', 'Tu cargo no tiene habilitado el envío de registros por WhatsApp.'))
  return true
}

export const whatsappWebRouter = Router()

const COLLECTION = 'whatsapp_messages'

// ── Envíos como trabajos en segundo plano (ver lib/send-jobs.ts) ───────────
// Con `async: true` en el body, cualquier POST /send* responde 202 con un
// jobId al instante; el envío sigue en el servidor aunque el teléfono pierda
// la señal, y el estado se consulta en GET /jobs/:id.
const JOBS_COLLECTION = 'whatsapp_send_jobs'
let jobsIndexReady = false
const sendJobs = createJobStore({
  async save(job) {
    const col = getDb().collection(JOBS_COLLECTION)
    if (!jobsIndexReady) {
      jobsIndexReady = true
      // Se borran solos a las 24 h; índices para buscar por id y la cola.
      void col.createIndex({ createdAtDate: 1 }, { expireAfterSeconds: 86_400 }).catch(() => { jobsIndexReady = false })
      void col.createIndex({ id: 1 }).catch(() => {})
      void col.createIndex({ state: 1, 'relay.sessionKey': 1 }).catch(() => {})
    }
    await col.updateOne({ id: job.id }, { $set: { ...job, createdAtDate: new Date(job.createdAt) } }, { upsert: true })
  },
  async load(id) {
    const doc = await getDb().collection(JOBS_COLLECTION).findOne({ id }, { projection: { _id: 0, createdAtDate: 0 } })
    return (doc as unknown as SendJob | null) ?? null
  },
  async claim(sessionKeys, claimer, nowIso) {
    const r = await getDb().collection(JOBS_COLLECTION).findOneAndUpdate(
      { state: 'queued', 'relay.sessionKey': { $in: sessionKeys } },
      { $set: { state: 'running', claimedBy: claimer, updatedAt: nowIso } },
      { sort: { createdAt: 1 }, returnDocument: 'after', projection: { _id: 0, createdAtDate: 0 } },
    )
    return (r as unknown as SendJob | null) ?? null
  },
})

function jobOwner(req: { session?: { user?: string; companyId?: string } }): string {
  return `${req.session?.companyId ?? ''}::${req.session?.user ?? ''}`
}

/** Ejecuta un envío (la misma ruta) sin cliente conectado y guarda el resultado en el trabajo. */
function runJobLocally(jobId: string, path: string, body: Record<string, unknown>, base: { realReq?: object; session?: unknown }): void {
  // Petición "hija" sin `async`, por la misma ruta. Si viene de una petición
  // real se hereda de ella (como antes); si llegó del otro servidor se arma
  // con los datos de sesión guardados en el trabajo.
  let innerReq: Record<string, unknown>
  if (base.realReq) {
    innerReq = Object.create(base.realReq) as Record<string, unknown>
    innerReq.body = body
  } else {
    innerReq = Object.assign(Object.create(null), {
      method: 'POST', url: path, originalUrl: path, path, body, query: {}, params: {}, headers: {}, session: base.session,
    })
  }
  const capture = captureResponse((status, data) => { void sendJobs.finish(jobId, status, data) })
  try {
    whatsappWebRouter(innerReq as never, capture as never, (err?: unknown) => {
      void sendJobs.finish(jobId, err ? 500 : 404, { message: err instanceof Error ? err.message : 'No se pudo completar el envío.' })
    })
  } catch (err) {
    void sendJobs.finish(jobId, 500, { message: err instanceof Error ? err.message : 'No se pudo completar el envío.' })
  }
}

whatsappWebRouter.use(async (req, res, next) => {
  if (req.method !== 'POST' || !/^\/send(-|$)/.test(req.path) || req.body?.async !== true) return next()
  const companyId = String(req.body?.companyId ?? req.session?.companyId ?? '')
  const userId = reqUserId(req)
  const { async: _omit, ...body } = req.body as Record<string, unknown>
  const input = { owner: jobOwner(req), companyId, kind: req.path }

  // La sesión de WhatsApp está abierta en el OTRO servidor: el envío queda en
  // cola y lo hace ese servidor (antes este se conectaba también y los dos se
  // cerraban la conexión mutuamente: "Connection Closed").
  try {
    const elsewhere = (await isUnified(companyId)) ? null : await openElsewhere(companyId, userId)
    if (elsewhere) {
      const job = await sendJobs.createQueued(input, {
        path: req.path, body, sessionKey: sessionKeyOf(companyId, userId),
        session: { ...(req.session ?? {}) } as Record<string, unknown>,
      })
      res.status(202).json({ jobId: job.id, state: 'queued' })
      return
    }
  } catch { /* se envía desde aquí */ }

  let job: SendJob
  try {
    job = await sendJobs.create(input)
  } catch {
    return next() // sin trabajo: se atiende de forma normal (síncrona)
  }
  res.status(202).json({ jobId: job.id, state: 'running' })
  runJobLocally(job.id, req.path, body, { realReq: req })
})

/**
 * Toma los envíos en cola de las sesiones que ESTE servidor tiene abiertas
 * (llegaron al otro servidor). Revisa cada 2 s.
 */
const RELAY_CLAIMER = `${process.env.RENDER_EXTERNAL_URL ?? 'local'}#${process.pid}`
let relayBusy = false
setInterval(() => {
  if (relayBusy) return
  const keys = openSessionKeys().filter((k) => hasOpenSocket(k))
  if (!keys.length) return
  relayBusy = true
  void (async () => {
    try {
      for (let n = 0; n < 5; n++) {
        const job = await sendJobs.claim(keys, RELAY_CLAIMER)
        if (!job?.relay) break
        console.log(`[whatsapp-web] Envío ${job.id} recibido del otro servidor (${job.relay.path}).`)
        runJobLocally(job.id, job.relay.path, job.relay.body, { session: job.relay.session })
      }
    } finally {
      relayBusy = false
    }
  })()
}, 2000).unref?.()

/** GET /api/whatsapp-web/jobs/:id → { state: running|done|error, httpStatus?, result? } */
whatsappWebRouter.get('/jobs/:id', async (req, res) => {
  const job = await sendJobs.get(String(req.params.id), jobOwner(req))
  if (!job) { res.status(404).json({ message: 'Envío no encontrado.' }); return }
  res.json({ jobId: job.id, state: job.state, httpStatus: job.httpStatus, result: job.result })
})

/**
 * Guarda anti-duplicados de envíos por WhatsApp.
 *
 * Un envío (foto/álbum/registro) NO es idempotente: si el cliente reintenta
 * —o el usuario hace doble clic, o la red reenvía la petición— mientras el
 * servidor sigue enviando, las fotos se DUPLICAN en el mismo chat. Esta guarda
 * deduplica por clave lógica: mientras un envío igual está en curso se devuelve
 * ese mismo resultado (sin reenviar) y, durante una ventana corta posterior, un
 * segundo intento idéntico tampoco vuelve a enviar.
 */
const inFlightSends = new Map<string, Promise<unknown>>()
const recentSends = new Map<string, { at: number; data: unknown }>()
const DEDUPE_WINDOW_MS = 12_000

function pruneRecentSends(): void {
  const now = Date.now()
  for (const [k, v] of recentSends) {
    if (now - v.at > DEDUPE_WINDOW_MS) recentSends.delete(k)
  }
}

/**
 * COLA POR CHAT: los envíos a un mismo chat salen uno detrás de otro (cada uno
 * completo: encabezado, álbum, textos), así dos envíos lanzados a la vez no se
 * mezclan en el chat y no se dispara una ráfaga desde el mismo número. Envíos a
 * chats distintos siguen saliendo en paralelo. Un error en un envío no frena
 * los que esperan detrás.
 */
// Mismo chat aunque llegue escrito distinto ("+57 300…", "57300…", JID).
const chatQueue = createChatQueue((c) => toJid(c).toLowerCase())

function enqueueForChat<T>(chat: string, run: () => Promise<T>): Promise<T> {
  return chatQueue.enqueue(chat, run)
}

/**
 * Ejecuta un envío una sola vez por clave; devuelve el resultado ya producido.
 * El envío entra en la cola de su chat (`chat`, o el 3.er segmento de la clave
 * `tipo|registro|chat|…`).
 */
async function sendOnce<T>(key: string, run: () => Promise<T>, chat = key.split('|')[2] ?? ''): Promise<{ data: T; deduped: boolean }> {
  pruneRecentSends()
  const recent = recentSends.get(key)
  if (recent) return { data: recent.data as T, deduped: true }
  const running = inFlightSends.get(key)
  if (running) return { data: (await running) as T, deduped: true }
  const started = enqueueForChat(chat, run)
  inFlightSends.set(key, started)
  try {
    const data = await started
    recentSends.set(key, { at: Date.now(), data })
    return { data, deduped: false }
  } finally {
    inFlightSends.delete(key)
  }
}

/**
 * Usuario dueño de la sesión de WhatsApp. La vinculación es POR USUARIO dentro
 * de la compañía: se toma del usuario autenticado (`req.session.user`, inyectado
 * por requireToken) y, si el cliente envía `userId` explícito, este tiene
 * prioridad. Sin usuario se conserva la sesión a nivel compañía.
 */
function reqUserId(req: { body?: any; query?: any; session?: { user?: string } }): string | undefined {
  return (req.body?.userId as string) || (req.query?.userId as string) || req.session?.user || undefined
}

const TURNOS_API_URL = (process.env.TURNOS_API_URL || '').replace(/\/$/, '')

async function isUnifiedMode(companyId?: string): Promise<boolean> {
  // Corte rápido sin tocar la DB: sin TURNOS_API_URL o sin companyId, jamás reenvía.
  if (!shouldForwardToTurnos({ turnosApiUrl: TURNOS_API_URL, companyId, whatsappUnified: true })) return false
  try {
    const doc = await getDb().collection('company_settings').findOne({ companyId })
    return shouldForwardToTurnos({ turnosApiUrl: TURNOS_API_URL, companyId, whatsappUnified: doc?.whatsappUnified })
  } catch {
    return false
  }
}

async function forwardToTurnos(
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  query?: Record<string, string | undefined>,
): Promise<{ status: number; data: any }> {
  const url = new URL(`${TURNOS_API_URL}/whatsapp-turnos${path}`)
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, v)
    }
  }
  const res = await fetch(url.toString(), {
    method,
    // Clave interna: /whatsapp-turnos exige autenticación (QA-06) y este reenvío es servidor→servidor.
    headers: { 'Content-Type': 'application/json', 'X-Ommex-Internal': getInternalServiceKey() },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data: any
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data }
}

// Caché corta del valor efectivo de `whatsappUnified` por empresa. Tiene TTL
// para que un cambio del ROOT (vincular/desvincular turnos) surta efecto sin
// necesidad de reiniciar ni de hacer logout.
const UNIFIED_TTL_MS = 30 * 1000
let unifiedCache: Record<string, { value: boolean; at: number }> = {}

/**
 * True SOLO si la empresa optó por el vínculo con turnos (`whatsappUnified===true`)
 * Y existe `TURNOS_API_URL`. Por defecto NO reenvía (Req 7.1, 7.3, 7.5; Property 4).
 */
async function isUnified(companyId?: string): Promise<boolean> {
  if (!companyId || !TURNOS_API_URL) return false
  const hit = unifiedCache[companyId]
  if (hit && Date.now() - hit.at < UNIFIED_TTL_MS) return hit.value
  const v = await isUnifiedMode(companyId)
  unifiedCache[companyId] = { value: v, at: Date.now() }
  return v
}

/**
 * Estado del vínculo con turnos para una empresa (para exponerlo en settings/
 * mfe). Es `false` si no hay `TURNOS_API_URL` o si la empresa no optó (Req 7.4).
 */
export async function isTurnosLinked(companyId?: string): Promise<boolean> {
  return isUnifiedMode(companyId)
}

export function resetUnifiedCache() { unifiedCache = {} }

async function uSendText(to: string, text: string, companyId?: string, userId?: string): Promise<{ id: string | null }> {
  if (await isUnified(companyId)) {
    const r = await forwardToTurnos('/send-text', 'POST', { to, text, companyId, userId })
    if (r.status >= 400) throw new Error(r.data?.message || `Error ${r.status}`)
    return { id: r.data?.id ?? null }
  }
  return sendText(to, text, companyId, userId)
}

async function uSendImage(to: string, imageUrl: string, caption?: string, companyId?: string, userId?: string): Promise<{ id: string | null }> {
  if (await isUnified(companyId)) {
    const r = await forwardToTurnos('/send-image', 'POST', { to, imageUrl, caption, companyId, userId })
    if (r.status >= 400) throw new Error(r.data?.message || `Error ${r.status}`)
    return { id: r.data?.id ?? null }
  }
  return sendImage(to, imageUrl, caption, companyId, userId)
}

async function uSendAlbum(to: string, urls: string[], caption?: string, companyId?: string, userId?: string): Promise<{ id: string | null; count: number; failed?: number[] }> {
  if (await isUnified(companyId)) {
    const r = await forwardToTurnos('/send-album', 'POST', {
      to,
      images: urls.map((imageUrl) => ({ imageUrl })),
      caption,
      // Fotos sin texto (para que se agrupen) y el texto justo después.
      captionPosition: 'after',
      // Mismo interruptor que el envío propio: álbum nativo salvo WHATSAPP_NATIVE_ALBUM=false.
      nativeAlbum: process.env.WHATSAPP_NATIVE_ALBUM !== 'false',
      companyId,
      userId,
    })
    if (r.status >= 400) throw new Error(r.data?.message || `Error ${r.status}`)
    return { id: r.data?.id ?? null, count: r.data?.count ?? urls.length }
  }
  return sendAlbum(to, urls, caption, companyId, userId)
}

async function uSendAudio(to: string, audioUrl: string, companyId?: string, mimetype?: string, userId?: string): Promise<{ id: string | null }> {
  if (await isUnified(companyId)) {
    const r = await forwardToTurnos('/send-audio', 'POST', { to, audioUrl, mimetype, companyId, userId })
    if (r.status >= 400) throw new Error(r.data?.message || `Error ${r.status}`)
    return { id: r.data?.id ?? null }
  }
  return sendAudio(to, audioUrl, companyId, mimetype, userId)
}

async function uSendDocument(
  to: string,
  docUrl: string | Buffer,
  opts: { fileName?: string; caption?: string; mimetype?: string } = {},
  companyId?: string,
  userId?: string,
): Promise<{ id: string | null }> {
  if (await isUnified(companyId)) {
    const r = await forwardToTurnos('/send-document', 'POST', {
      to,
      // Un Buffer (archivo generado en el navegador) viaja en base64; una URL, como siempre.
      ...(typeof docUrl === 'string' ? { documentUrl: docUrl } : { base64: docUrl.toString('base64') }),
      fileName: opts.fileName,
      caption: opts.caption,
      mimetype: opts.mimetype,
      companyId,
      userId,
    })
    if (r.status >= 400) throw new Error(r.data?.message || `Error ${r.status}`)
    return { id: r.data?.id ?? null }
  }
  return sendDocument(to, docUrl, opts, companyId, userId)
}

whatsappWebRouter.get('/status', async (req, res) => {
  const companyId = (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/status', 'GET', undefined, companyId ? { companyId, userId } : undefined)
    return res.status(r.status).json(r.data)
  }
  // Considera el otro servidor: si la sesión está abierta allá, aquí también
  // se informa "conectado" (los envíos se le pasan a él).
  try { res.json(await getStatusShared(companyId, userId)) } catch { res.json(getStatus(companyId, userId)) }
})

/** Inicia la conexión (si no está activa) y devuelve el estado. */
whatsappWebRouter.post('/start', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  // resumeOnly: solo reconectar una sesión ya vinculada (arranque automático
  // de la app); no abre un QR nuevo que nadie va a escanear.
  const resumeOnly = req.body?.resumeOnly === true
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/start', 'POST', { companyId, userId, resumeOnly })
    return res.status(r.status).json(r.data)
  }
  try {
    // Si la sesión ya está abierta en el otro servidor no se conecta aquí
    // (dos conexiones a la vez se cierran entre sí).
    if (!(await openElsewhere(companyId, userId).catch(() => null))) await startWhatsAppWeb(companyId, userId, { onlyIfLinked: resumeOnly })
    res.json(await getStatusShared(companyId, userId).catch(() => getStatus(companyId, userId)))
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo iniciar WhatsApp Web.' })
  }
})

/**
 * Devuelve el QR actual. Si aún no hay socket, intenta iniciar y pide reintentar.
 * Formatos: por defecto imagen PNG; con ?format=json devuelve { qr } (data URL).
 */
whatsappWebRouter.get('/qr', async (req, res) => {
  const companyId = (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/qr', 'GET', undefined, { companyId, userId, format: req.query.format as string | undefined })
    return res.status(r.status).json(r.data)
  }
  try {
    const st = getStatus(companyId, userId)
    if (st.status === 'disconnected') await startWhatsAppWeb(companyId, userId)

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
whatsappWebRouter.post('/pairing-code', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  const phoneNumber = (req.body?.phoneNumber as string) || ''
  if (!phoneNumber) { res.status(400).json({ message: 'Debes enviar "phoneNumber" en formato internacional (p. ej. 573001234567).' }); return }
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/pairing-code', 'POST', { phoneNumber, companyId, userId })
    return res.status(r.status).json(r.data)
  }
  try {
    const code = await requestPairingCode(companyId, userId, phoneNumber)
    res.json({ pairingCode: code, status: getStatus(companyId, userId).status })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo generar el código de vinculación.' })
  }
})

/**
 * Envía un mensaje.
 * Body: { to, text?, imageUrl?, caption?, companyId?, trackingCode? }
 * `to` puede ser un número (+57...) o un JID de grupo (xxxxx@g.us).
 */
whatsappWebRouter.post('/send', async (req, res) => {
  const { to, text, imageUrl, caption, companyId, trackingCode } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido (número o JID de grupo).' }); return }
  if (!text && !imageUrl) { res.status(400).json({ message: 'Debes enviar "text" o "imageUrl".' }); return }

  if (await isUnifiedMode(companyId)) {
    const path = imageUrl ? '/send-image' : '/send-text'
    const body = imageUrl
      ? { to, imageUrl, caption, companyId, userId }
      : { to, text, companyId, userId }
    const r = await forwardToTurnos(path, 'POST', body)
    if (r.status >= 200 && r.status < 300) {
      try {
        await getDb().collection(COLLECTION).insertOne({
          direction: 'outbound', channel: 'whatsapp-web', to: toJid(to),
          body: caption ?? text ?? null, imageUrl: imageUrl ?? null,
          messageId: r.data?.id ?? null, companyId: companyId ?? null,
          trackingCode: trackingCode ?? null, createdAt: new Date().toISOString(),
        })
      } catch { /* db opcional */ }
    }
    return res.status(r.status).json(r.data)
  }

  try {
    const result = await enqueueForChat(to, () => (imageUrl
      ? sendImage(to, imageUrl, caption, companyId, userId)
      : sendText(to, text, companyId, userId)))

    try {
      await getDb().collection(COLLECTION).insertOne({
        direction: 'outbound',
        channel: 'whatsapp-web',
        to: toJid(to),
        body: caption ?? text ?? null,
        imageUrl: imageUrl ?? null,
        messageId: result.id,
        companyId: companyId ?? null,
        trackingCode: trackingCode ?? null,
        createdAt: new Date().toISOString(),
      })
    } catch { /* db opcional */ }

    res.json({ message: 'Mensaje enviado.', id: result.id })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el mensaje.' })
  }
})

/**
 * POST /api/whatsapp-web/send-github
 * Sube una imagen (base64) a GitHub y la envía por WhatsApp.
 * Body: { to, base64, caption?, path?, fileName?, companyId?, trackingCode? }
 */
whatsappWebRouter.post('/send-github', async (req, res) => {
  const { to, base64, caption, path, fileName, companyId, trackingCode } = req.body ?? {}
  const userId = reqUserId(req)
  if (!to) { res.status(400).json({ message: 'El destino "to" es requerido (número o JID de grupo).' }); return }
  if (!base64) { res.status(400).json({ message: '"base64" (imagen) es requerido.' }); return }
  if (!isGitHubConfigured()) { res.status(502).json({ message: 'GitHub no está configurado en el servidor (GITHUB_TOKEN/OWNER/REPO).' }); return }

  try {
    const result = await enqueueForChat(to, () => sendImageFromGitHub(to, base64, caption, { path, fileName }, companyId, userId))
    try {
      await getDb().collection(COLLECTION).insertOne({
        direction: 'outbound',
        channel: 'whatsapp-web',
        to: toJid(to),
        body: caption ?? null,
        imageUrl: result.rawUrl,
        messageId: result.id,
        companyId: companyId ?? null,
        trackingCode: trackingCode ?? null,
        createdAt: new Date().toISOString(),
      })
    } catch { /* db opcional */ }
    res.json({ message: 'Imagen subida a GitHub y enviada.', id: result.id, url: result.rawUrl })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo subir/enviar la imagen.' })
  }
})

/**
 * POST /api/whatsapp-web/send-operation
 * Envía un registro completo en secuencia (encabezado → por producto: info + fotos)
 * al destino configurado de la empresa (o al "to" del body).
 * Body: { trackingCode, to? }
 *
 * Las fotos ya están almacenadas (GitHub/R2); se envían por su URL. Entre
 * mensajes se intercala una pausa para reducir el riesgo de bloqueo.
 */
whatsappWebRouter.post('/send-operation', async (req, res) => {
  const { trackingCode, to: toOverride, headerFields, headerOnly } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode) { res.status(400).json({ message: 'trackingCode es requerido.' }); return }
  if (await denyRegistroWhatsapp(req, res)) return
  // Campos de cabecera a incluir en el mensaje de encabezado. Si no se envía,
  // se incluyen todos (compatibilidad). Valores: 'tipo','placa','operador','ruta','fecha','totales'.
  const hf: string[] | null = Array.isArray(headerFields) ? headerFields.map(String) : null
  const includeField = (f: string) => !hf || hf.includes(f)
  // Si headerOnly=true, envía SOLO el encabezado (para la matriz mensaje×chat).
  const onlyHeader = headerOnly === true

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    // Re-firma las URLs de R2 (caducan a los ~7 días) para que Baileys pueda
    // descargar los bytes. Sin esto, las fotos antiguas devolvían 403 y no se
    // enviaban. Es best-effort: con base pública o sin R2, no altera nada.
    {
      const { refreshPhotoUrls } = await import('../lib/storage.js')
      if (Array.isArray(op.photos)) op.photos = await refreshPhotoUrls(op.photos as Array<{ fileId?: string; driveUrl?: string }>)
      if (Array.isArray(op.lineaBlanca)) {
        op.lineaBlanca = await Promise.all(
          (op.lineaBlanca as Array<{ photos?: Array<{ fileId?: string; driveUrl?: string }> }>).map(async (p) => ({
            ...p,
            photos: Array.isArray(p.photos) ? await refreshPhotoUrls(p.photos) : p.photos,
          })),
        )
      }
    }

    // Sesión de WhatsApp de ESTA empresa (multi-tenant).
    const companyId = (op.companyId as string | undefined) || undefined

    // Resolver destino: body > config de la empresa
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    // Un envío por (registro + destino + modo) se hace UNA sola vez, aunque el
    // cliente reintente o se pulse dos veces.
    const sendKey = `op|${trackingCode}|${to}|${onlyHeader ? 'h' : 'f'}|${(hf ?? []).join(',')}`
    const { data: result, deduped } = await sendOnce(sendKey, async () => {

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
    // Pausa entre mensajes (anti-spam). Las fotos ya están descargadas de
    // antemano y las sueltas van juntas en álbum, así que hay muchos menos
    // mensajes y basta una pausa corta para no saturar el socket.
    const PAUSE = 250
    /** Reintenta un envío importante (encabezado, datos) si la conexión parpadea. */
    const withRetry = async <T,>(run: () => Promise<T>, tries = 2): Promise<T> => {
      let last: unknown
      for (let a = 0; a < tries; a++) {
        try { return await run() } catch (err) { last = err; if (a < tries - 1) await delay(1000 * (a + 1)) }
      }
      throw last
    }

    type Photo = { driveUrl?: string; fileId?: string; comment?: string; stepName?: string; timestamp?: string; mediaType?: 'image' | 'audio' | 'document'; fileName?: string; mimeType?: string }
    const hasUrl = (ph: Photo) => {
      const u = ph.driveUrl
      return Boolean(u && u !== 'pending-verification' && /^https?:\/\//.test(u))
    }
    // Sólo las imágenes van por el flujo de foto/álbum.
    const isSendable = (ph: Photo) => hasUrl(ph) && (!ph.mediaType || ph.mediaType === 'image')
    // Una nota es un mensaje de solo texto (sin imagen) con comentario.
    const isNote = (ph: Photo) => !hasUrl(ph) && Boolean((ph.comment ?? '').trim())

    // Fechas en hora de Colombia (el servidor corre en UTC).
    const fmt = (iso?: string) =>
      iso ? new Date(iso).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : ''
    const inicio = fmt(op.createdAt as string)
    const fin = op.completedAt ? fmt(op.completedAt as string) : ''

    let sent = 0
    let failedParts = 0
    const noteFailure = (label: string, err: unknown) => {
      failedParts++
      console.warn(`[whatsapp-web] ${label}:`, err instanceof Error ? err.message : err)
    }

    // Conteo de fotos para el cierre (qué se envió y qué faltó).
    let photosSent = 0
    let photosTotal = 0
    const shortfalls: Shortfall[] = []
    const prodList = (op.lineaBlanca as Array<{ productCode: string; labelData?: { descripcion?: string }; photos: Photo[] }>) ?? []

    // Descarga adelantada: mientras sale el encabezado, todas las fotos del
    // registro bajan en paralelo; cada álbum ya encuentra sus bytes listos.
    // (En modo unificado las envía turnos, que descarga por su cuenta.)
    if (!onlyHeader && !(await isUnified(companyId))) {
      const all = [...((op.photos as Photo[]) ?? []), ...prodList.flatMap((p) => p.photos ?? [])]
      prefetchImages(all.filter(isSendable).map((p) => p.driveUrl as string))
    }

    // 1. Encabezado con los datos del registro e índice de productos. Se
    //    reintenta: antes, si fallaba una vez, el registro llegaba sin datos.
    let customTypes: Array<{ id?: string; label?: string }> = []
    try {
      const st = companyId ? await getDb().collection('company_settings').findOne({ companyId }, { projection: { operationTypes: 1 } }) : null
      customTypes = Array.isArray(st?.operationTypes) ? st!.operationTypes as typeof customTypes : []
    } catch { /* sin nombres personalizados */ }
    const header = buildHeader({
      trackingCode: String(op.trackingCode),
      type: typeLabel(op.operationType as string, customTypes),
      plate: op.vehiclePlate ? String(op.vehiclePlate) : '',
      operator: op.operatorName ? String(op.operatorName) : '',
      route: routeLine(op as SummaryOp),
      start: inicio,
      end: fin,
      totals: totalsLine(op as SummaryOp),
      products: onlyHeader ? [] : prodList.map((p) => ({
        code: p.productCode,
        desc: p.labelData?.descripcion,
        photos: (p.photos ?? []).filter(isSendable).length,
      })),
    }, hf)
    try {
      await withRetry(() => uSendText(to, header, companyId, userId))
      sent++
      await delay(PAUSE)
    } catch (err) {
      noteFailure('No se pudo enviar el encabezado del registro', err)
    }

    // Si solo se pidió el encabezado, termina aquí (matriz mensaje×chat).
    if (onlyHeader) {
      return { message: 'Encabezado enviado.', to, sent }
    }

    // 2. Fotos generales y NOTAS de texto, en el orden del registro. Se agrupan
    //    para mandar menos mensajes (ver groupGeneralItems): las sueltas sin
    //    comentario van juntas en un álbum en vez de una por una.
    type GenItem = Photo & { groupId?: string }
    const generalItems = (op.photos as GenItem[]) ?? []
    const segments = groupGeneralItems(generalItems.map((it) => ({
      kind: isNote(it) ? 'note' as const
        : it.mediaType === 'audio' && hasUrl(it) ? 'audio' as const
          : it.mediaType === 'document' && hasUrl(it) ? 'document' as const
            : isSendable(it) ? 'image' as const : 'skip' as const,
      groupId: it.groupId,
      comment: it.comment,
    })))

    // Qué fotos NO salieron, con su posición en el registro: se reintentan al
    // final (cuando la conexión vuelve) y lo que siga faltando se informa para
    // poder reenviar SOLO eso desde la app, sin duplicar lo que ya llegó.
    type Pending = { label: string; kind: 'general' | 'product'; productCode?: string; urls: string[]; idx: number[]; caption?: string; fullFail: boolean }
    const pending: Pending[] = []
    let unknownMissing = 0 // modo vinculado con turnos: se sabe cuántas, no cuáles
    const unknownBy = new Map<string, number>()

    /** Envía fotos (1 = imagen, 2+ = álbum). `failed` = posiciones dentro de `urls`. */
    const sendPhotos = async (urls: string[], caption: string | undefined): Promise<{ got: number; failed: number[]; known: boolean }> => {
      if (urls.length === 1) {
        try {
          await withRetry(() => uSendImage(to, urls[0], caption, companyId, userId), 2)
          return { got: 1, failed: [], known: true }
        } catch (err) {
          noteFailure('No se pudo enviar una foto del registro', err)
          return { got: 0, failed: [0], known: true }
        }
      }
      try {
        const r = await uSendAlbum(to, urls, caption, companyId, userId)
        if (Array.isArray(r.failed)) return { got: r.count, failed: r.failed, known: true }
        return { got: r.count, failed: [], known: r.count >= urls.length }
      } catch (err) {
        noteFailure('No se pudo enviar un grupo de fotos del registro', err)
        const f = (err as { failed?: number[] }).failed
        return { got: 0, failed: Array.isArray(f) ? f : urls.map((_, i) => i), known: true }
      }
    }

    /** Registra lo que faltó de un envío. */
    const track = (base: Omit<Pending, 'urls' | 'idx' | 'fullFail'>, urls: string[], idx: number[], r: { got: number; failed: number[]; known: boolean }) => {
      sent += r.got
      photosSent += r.got
      if (!r.known) {
        const n = urls.length - r.got
        unknownMissing += n
        unknownBy.set(base.label, (unknownBy.get(base.label) ?? 0) + n)
        return
      }
      if (r.failed.length) {
        pending.push({ ...base, urls: r.failed.map((i) => urls[i]), idx: r.failed.map((i) => idx[i]), fullFail: r.got === 0 })
      }
    }

    for (const seg of segments) {
      if (seg.kind === 'note') {
        const item = generalItems[seg.index]
        const hora = item.timestamp ? fmt(item.timestamp) : ''
        const txt = hora ? `📝 ${item.comment}\n🕒 ${hora}` : `📝 ${item.comment}`
        try { await withRetry(() => uSendText(to, txt, companyId, userId), 2); sent++ } catch (err) { noteFailure('No se pudo enviar una nota del registro', err) }
      } else if (seg.kind === 'audio') {
        const item = generalItems[seg.index]
        try { await uSendAudio(to, item.driveUrl as string, companyId, item.mimeType, userId); sent++ } catch (err) { noteFailure('No se pudo enviar un audio del registro', err) }
      } else if (seg.kind === 'document') {
        const item = generalItems[seg.index]
        try {
          await uSendDocument(to, item.driveUrl as string, { fileName: item.fileName, caption: item.comment, mimetype: item.mimeType }, companyId, userId)
          sent++
        } catch (err) { noteFailure('No se pudo enviar un documento del registro', err) }
      } else if (seg.kind === 'photos') {
        const urls = seg.indices.map((ix) => generalItems[ix].driveUrl as string)
        photosTotal += urls.length
        const r = await sendPhotos(urls, seg.caption)
        track({ label: 'Fotos generales', kind: 'general', caption: seg.caption }, urls, seg.indices, r)
      }
      await delay(PAUSE)
    }

    // 3. Por cada producto: sus fotos como un ÁLBUM con "📦 1/4 · CÓDIGO" y la
    //    descripción. Los productos sin fotos también se envían (solo texto).
    const products = prodList
    for (let pi = 0; pi < products.length; pi++) {
      const prod = products[pi]
      // Dedupe por URL dentro del envío del producto (se guarda la posición original).
      const seenProdUrls = new Set<string>()
      const items = (prod.photos ?? []).map((p, i) => ({ p, i })).filter(({ p }) => {
        if (!isSendable(p)) return false
        const u = p.driveUrl as string
        if (seenProdUrls.has(u)) return false
        seenProdUrls.add(u)
        return true
      })
      const caption = productCaption({
        code: prod.productCode,
        desc: prod.labelData?.descripcion,
        notes: items.map(({ p }) => p.comment ?? ''),
      }, pi, products.length)

      if (items.length === 0) {
        try {
          await withRetry(() => uSendText(to, `${caption}\n(sin fotos)`, companyId, userId))
          sent++
        } catch (err) {
          noteFailure(`No se pudieron enviar los datos del producto ${prod.productCode}`, err)
        }
        await delay(PAUSE)
        continue
      }

      const urls = items.map(({ p }) => p.driveUrl as string)
      photosTotal += urls.length
      const r = await sendPhotos(urls, caption)
      track({ label: `Producto ${prod.productCode}`, kind: 'product', productCode: prod.productCode, caption }, urls, items.map(({ i }) => i), r)
      await delay(PAUSE)
    }

    // 4. Segunda oportunidad para TODO lo que faltó (también los álbumes que
    //    salieron a medias), cuando la conexión haya vuelto. Solo se reenvían
    //    las fotos que no llegaron: no se duplica nada.
    const missingItems: Array<{ label: string; kind: 'general' | 'product'; productCode?: string; photoIndices: number[] }> = []
    if (pending.length) {
      if (!(await isUnified(companyId))) await waitForConnection(companyId, userId, 45_000)
      await delay(1500)
      for (const p of pending) {
        // Álbum que no salió: con su texto completo. Fotos sueltas que faltaron:
        // con un texto corto para saber a qué pertenecen.
        const cap = p.fullFail ? p.caption : `${p.kind === 'product' ? `📦 *${p.productCode}*` : '🖼️ Fotos generales'} · fotos que faltaban`
        const r = await sendPhotos(p.urls, cap)
        sent += r.got
        photosSent += r.got
        const still = r.known ? r.failed : []
        if (!r.known) {
          unknownMissing += p.urls.length - r.got
          unknownBy.set(p.label, (unknownBy.get(p.label) ?? 0) + p.urls.length - r.got)
        }
        if (r.got === 0 && p.fullFail && p.caption) {
          // Sin ninguna foto: al menos los datos del producto no se pierden.
          try { await uSendText(to, p.caption, companyId, userId); sent++ } catch { /* ya informado */ }
        }
        if (still.length) {
          missingItems.push({ label: p.label, kind: p.kind, productCode: p.productCode, photoIndices: still.map((i) => p.idx[i]) })
        }
        await delay(PAUSE)
      }
    }
    for (const m of missingItems) shortfalls.push({ label: m.label, missing: m.photoIndices.length })
    for (const [label, n] of unknownBy) if (n > 0) shortfalls.push({ label, missing: n })
    void unknownMissing

    if (sent === 0 && failedParts > 0) {
      // Falló todo: igual se informa qué fotos reenviar ("Reenviar faltantes").
      throw Object.assign(new Error('No se pudo completar el envío del registro por WhatsApp.'), { missing: missingItems, photosSent, photosTotal })
    }

    // Sin mensaje de "Fin del registro" en el chat: el resultado (y lo que
    // faltó) se muestra en la notificación de la app.
    const missing = shortfalls.reduce((s, x) => s + x.missing, 0)
    const partial = failedParts > 0 || missing > 0
    return partial
      ? {
          message: missing > 0
            ? `Registro enviado con faltantes: ${photosSent} de ${photosTotal} foto(s).`
            : `Registro enviado parcialmente a WhatsApp (${sent} mensaje(s)).`,
          to,
          sent,
          partial: true,
          failedParts,
          photosSent,
          photosTotal,
          shortfalls,
          missing: missingItems,
        }
      : { message: `Registro enviado completo: ${photosSent} foto(s).`, to, sent, partial: false, failedParts: 0, photosSent, photosTotal }
    })
    res.json({ ...result, ...(deduped ? { deduped: true } : {}) })
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar operación:', err instanceof Error ? err.message : err)
    const extra = err as { missing?: unknown; photosSent?: number; photosTotal?: number }
    res.status(502).json({
      message: err instanceof Error ? err.message : 'No se pudo enviar el registro.',
      ...(Array.isArray(extra?.missing) ? { missing: extra.missing, photosSent: extra.photosSent, photosTotal: extra.photosTotal } : {}),
    })
  }
})

/**
 * POST /api/whatsapp-web/send-product
 * Envía UN producto (sus fotos como álbum + título/observaciones) al destino.
 * Body: { trackingCode, productCode, to? }
 */
whatsappWebRouter.post('/send-product', async (req, res) => {
  const { trackingCode, productCode, to: toOverride } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode || !productCode) { res.status(400).json({ message: 'trackingCode y productCode son requeridos.' }); return }
  if (await denyRegistroWhatsapp(req, res)) return

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    const companyId = (op.companyId as string | undefined) || undefined
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    type Photo = { driveUrl?: string; comment?: string }
    const isSendable = (ph: Photo) => {
      const u = ph.driveUrl
      return Boolean(u && u !== 'pending-verification' && /^https?:\/\//.test(u))
    }

    const products = (op.lineaBlanca as Array<{ productCode: string; labelData?: { descripcion?: string }; photos: Photo[] }>) ?? []
    const prod = products.find((p) => p.productCode === productCode)
    if (!prod) { res.status(404).json({ message: `Producto "${productCode}" no encontrado.` }); return }

    // `photoIndices` (opcional): reenviar SOLO esas fotos (las que faltaron).
    const only = Array.isArray(req.body?.photoIndices)
      ? new Set((req.body.photoIndices as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 0))
      : null
    // Dedupe por URL dentro del envío (se guarda la posición original de cada foto).
    const seenUrls = new Set<string>()
    const items = (prod.photos ?? []).map((p, i) => ({ p, i })).filter(({ p, i }) => {
      if (only && !only.has(i)) return false
      if (!isSendable(p)) return false
      const u = p.driveUrl as string
      if (seenUrls.has(u)) return false
      seenUrls.add(u)
      return true
    })
    if (items.length === 0) { res.status(400).json({ message: only ? 'Esas fotos ya no están disponibles para enviar.' : 'El producto no tiene fotos subidas para enviar.' }); return }

    const desc = prod.labelData?.descripcion ? `\n${prod.labelData.descripcion}` : ''
    const obsList = [...new Set(items.map(({ p }) => (p.comment ?? '').trim()).filter(Boolean))]
    const obs = obsList.length ? `\n📝 ${obsList.join(' · ')}` : ''
    // Línea 1: código en negrita. Línea 2: descripción (con Cliente/Placa de la
    // DATA). Línea 3 (si hay): observaciones. Al reenviar faltantes, un texto corto.
    const caption = only
      ? `📦 *${prod.productCode}* · fotos que faltaban (${items.length})`
      : `*${prod.productCode}*${desc}${obs}`
    const label = `Producto ${prod.productCode}`
    const urls = items.map(({ p }) => p.driveUrl as string)

    // Un producto (registro + destino + fotos) se envía UNA sola vez por ventana corta.
    const sendKey = `prod|${trackingCode}|${to}|${productCode}|${only ? items.map(({ i }) => i).join(',') : 'all'}`
    try {
      const { data: result, deduped } = await sendOnce(sendKey, async () => {
        const r = await uSendAlbum(to, urls, caption, companyId, userId)
        const failed = Array.isArray(r.failed) ? r.failed : []
        const missing = failed.length ? [{ label, kind: 'product' as const, productCode: prod.productCode, photoIndices: failed.map((k) => items[k].i) }] : []
        return {
          message: failed.length
            ? `Producto ${productCode}: ${r.count} de ${urls.length} foto(s).`
            : `Producto ${productCode} enviado (${r.count} foto(s)).`,
          to, sent: r.count, photosSent: r.count, photosTotal: urls.length,
          partial: failed.length > 0 || r.count < urls.length,
          shortfalls: failed.length ? [{ label, missing: failed.length }] : [],
          missing,
        }
      })
      res.json({ ...result, ...(deduped ? { deduped: true } : {}) })
    } catch (err) {
      // Ninguna foto salió: se informa cuáles reenviar.
      const f = (err as { failed?: number[] }).failed
      const idx = (Array.isArray(f) ? f : urls.map((_, k) => k)).map((k) => items[k]?.i).filter((n): n is number => n !== undefined)
      res.status(502).json({
        message: err instanceof Error ? err.message : 'No se pudo enviar el producto.',
        photosSent: 0, photosTotal: urls.length,
        missing: [{ label, kind: 'product', productCode: prod.productCode, photoIndices: idx }],
      })
    }
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar producto:', err)
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el producto.' })
  }
})

/**
 * POST /api/whatsapp-web/send-photo-group
 * Envía un grupo de fotos (álbum) de la operación al destino configurado.
 * Body: { trackingCode, photoIndices: number[], to? }
 */
whatsappWebRouter.post('/send-photo-group', async (req, res) => {
  const { trackingCode, photoIndices, to: toOverride } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode || !Array.isArray(photoIndices) || photoIndices.length === 0) {
    res.status(400).json({ message: 'trackingCode y photoIndices (array) son requeridos.' }); return
  }
  if (await denyRegistroWhatsapp(req, res)) return

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    const companyId = (op.companyId as string | undefined) || undefined
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    type Photo = { driveUrl?: string; comment?: string; stepName?: string }
    const photos = (op.photos as Photo[]) ?? []
    // Dedupe por índice y por URL dentro del envío (una imagen → un solo envío).
    const seenIdx = new Set<number>()
    const seenUrls = new Set<string>()
    const sendable = (photoIndices as number[])
      .filter((idx) => { if (seenIdx.has(idx)) return false; seenIdx.add(idx); return true })
      .map((idx) => photos[idx])
      .filter((p) => {
        if (!(p && p.driveUrl && p.driveUrl !== 'pending-verification' && /^https?:\/\//.test(p.driveUrl ?? ''))) return false
        const u = p.driveUrl as string
        if (seenUrls.has(u)) return false
        seenUrls.add(u)
        return true
      })
    if (sendable.length === 0) { res.status(400).json({ message: 'Ninguna de las fotos seleccionadas está disponible para envío.' }); return }

    // Caption = solo el comentario real del usuario (si alguna foto lo tiene).
    // NO se usa stepName ("Registro fotográfico") como texto del mensaje.
    const withComment = sendable.find((p) => (p.comment ?? '').trim())
    const captionText = (withComment?.comment ?? '').trim() || undefined
    // Posición de cada foto enviada en el registro (para reenviar las que falten).
    const sendIdx = sendable.map((p) => photos.indexOf(p))
    const urls = sendable.map((p) => p.driveUrl as string)
    // Clave estable: mismo registro + destino + conjunto exacto de fotos.
    const groupKey = [...urls].join('|')
    try {
      const { data: result, deduped } = await sendOnce(`grp|${trackingCode}|${to}|${groupKey}`, async () => {
        const r = await uSendAlbum(to, urls, captionText, companyId, userId)
        const failed = Array.isArray(r.failed) ? r.failed : []
        return {
          message: failed.length ? `Álbum: ${r.count} de ${urls.length} foto(s).` : `Álbum enviado (${r.count} foto(s)).`,
          to, sent: r.count, photosSent: r.count, photosTotal: urls.length,
          partial: failed.length > 0 || r.count < urls.length,
          shortfalls: failed.length ? [{ label: 'Fotos generales', missing: failed.length }] : [],
          missing: failed.length ? [{ label: 'Fotos generales', kind: 'general' as const, photoIndices: failed.map((k) => sendIdx[k]) }] : [],
        }
      })
      res.json({ ...result, ...(deduped ? { deduped: true } : {}) })
    } catch (err) {
      const f = (err as { failed?: number[] }).failed
      res.status(502).json({
        message: err instanceof Error ? err.message : 'No se pudo enviar el álbum.',
        photosSent: 0, photosTotal: urls.length,
        missing: [{ label: 'Fotos generales', kind: 'general', photoIndices: (Array.isArray(f) ? f : urls.map((_, k) => k)).map((k) => sendIdx[k]) }],
      })
    }
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar álbum:', err)
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el álbum.' })
  }
})

/**
 * POST /api/whatsapp-web/send-photo
 * Envía UNA foto individual de la operación (por índice) al destino configurado.
 * Body: { trackingCode, photoIndex, to? }
 */
whatsappWebRouter.post('/send-photo', async (req, res) => {
  const { trackingCode, photoIndex, to: toOverride } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode || photoIndex === undefined || photoIndex === null) {
    res.status(400).json({ message: 'trackingCode y photoIndex son requeridos.' }); return
  }
  if (await denyRegistroWhatsapp(req, res)) return
  const idx = Number(photoIndex)
  if (!Number.isFinite(idx) || idx < 0) {
    res.status(400).json({ message: 'photoIndex debe ser un número entero no negativo.' }); return
  }

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    const companyId = (op.companyId as string | undefined) || undefined
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    type Photo = { driveUrl?: string; comment?: string; stepName?: string; mediaType?: string; mimeType?: string; fileName?: string }
    const photos = (op.photos as Photo[]) ?? []
    const photo = photos[idx]
    if (!photo) { res.status(404).json({ message: `No existe foto en el índice ${idx}.` }); return }

    const url = photo.driveUrl
    const isNote = (photo as { fileId?: string }).fileId === 'note' || photo.stepName === 'Nota'
    const noImage = !url || url === 'pending-verification' || !/^https?:\/\//.test(url)

    // Nota de solo texto (sin imagen) → se envía como mensaje de texto.
    if (isNote || (noImage && !photo.mediaType)) {
      const text = (photo.comment ?? '').trim()
      if (!text) { res.status(400).json({ message: 'La nota no tiene texto para enviar.' }); return }
      const r = await uSendText(to, text, companyId, userId)
      res.json({ message: 'Mensaje enviado a WhatsApp.', to, id: r.id })
      return
    }

    if (noImage) {
      res.status(400).json({ message: 'La foto aún no está disponible para envío (pendiente de subida).' }); return
    }

    // Una foto concreta (registro + destino + índice) se envía UNA sola vez.
    const { data: result, deduped } = await sendOnce(`ph|${trackingCode}|${to}|${idx}`, async () => {
      // Solo el comentario real del usuario; NO el stepName ("Registro
      // fotográfico") como texto del mensaje.
      const caption = (photo.comment ?? '').trim() || undefined

      // Audio, documento o imagen — usar el helper adecuado.
      if (photo.mediaType === 'audio') {
        const r = await uSendAudio(to, url, companyId, photo.mimeType, userId)
        return { message: 'Audio enviado a WhatsApp.', to, id: r.id }
      }
      if (photo.mediaType === 'document') {
        const r = await uSendDocument(to, url, { fileName: photo.fileName, caption, mimetype: photo.mimeType }, companyId, userId)
        return { message: 'Documento enviado a WhatsApp.', to, id: r.id }
      }
      const r = await uSendImage(to, url, caption, companyId, userId)
      return { message: 'Foto enviada a WhatsApp.', to, id: r.id }
    })
    res.json({ ...result, ...(deduped ? { deduped: true } : {}) })
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar foto individual:', err)
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar la foto.' })
  }
})

/**
 * POST /api/whatsapp-web/send-audio
 * Envía un audio (nota de voz) al destino configurado de la empresa.
 * Body: { trackingCode, audioUrl, to? }
 */
whatsappWebRouter.post('/send-audio', async (req, res) => {
  const { trackingCode, audioUrl, mimetype, to: toOverride } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode) { res.status(400).json({ message: 'trackingCode es requerido.' }); return }
  if (!audioUrl) { res.status(400).json({ message: 'audioUrl es requerido.' }); return }

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    const companyId = (op.companyId as string | undefined) || undefined
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    const r = await enqueueForChat(to, () => uSendAudio(to, audioUrl, companyId, mimetype, userId))
    res.json({ message: 'Audio enviado a WhatsApp.', to, id: r.id })
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar audio:', err)
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el audio.' })
  }
})

/**
 * POST /api/whatsapp-web/send-document
 * Envía un documento (PDF, Excel, etc.) al destino configurado de la empresa.
 * Body: { trackingCode, documentUrl, fileName?, caption?, mimetype?, to? }
 */
whatsappWebRouter.post('/send-document', async (req, res) => {
  const { trackingCode, documentUrl, fileName, caption, mimetype, to: toOverride } = req.body ?? {}
  const userId = reqUserId(req)
  if (!trackingCode) { res.status(400).json({ message: 'trackingCode es requerido.' }); return }
  if (!documentUrl) { res.status(400).json({ message: 'documentUrl es requerido.' }); return }

  try {
    const { getOperationsCollection, getDb } = await import('../lib/mongodb.js')
    const op = await getOperationsCollection().findOne({ trackingCode })
    if (!op) { res.status(404).json({ message: 'Operación no encontrada.' }); return }

    const companyId = (op.companyId as string | undefined) || undefined
    let to = (toOverride ?? '').trim()
    if (!to && op.companyId) {
      const settings = await getDb().collection('company_settings').findOne({ companyId: op.companyId })
      to = (settings?.whatsappTo as string) ?? ''
    }
    if (!to) { res.status(400).json({ message: 'No hay destino de WhatsApp configurado para esta empresa.' }); return }

    const r = await enqueueForChat(to, () => uSendDocument(to, documentUrl, { fileName, caption, mimetype }, companyId, userId))
    res.json({ message: 'Documento enviado a WhatsApp.', to, id: r.id })
  } catch (err) {
    console.error('[whatsapp-web] Error al enviar documento:', err)
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo enviar el documento.' })
  }
})

/**
 * POST /api/whatsapp-web/send-file
 * Envía un archivo Excel/CSV/PDF generado en el navegador (base64). Ver routes/send-file.ts para el contrato.
 */
whatsappWebRouter.post('/send-file', createSendFileHandler({
  store: createMongoSendAuditStore(() => getDb()),
  loadSettings: async (companyId) => (await getDb().collection('company_settings').findOne({ companyId })) as Record<string, unknown> | null,
  isConnected: async (companyId, userId) => {
    try {
      if (await isUnifiedMode(companyId)) {
        const r = await forwardToTurnos('/status', 'GET', undefined, { companyId, userId })
        return r.status < 400 && r.data?.status === 'open'
      }
      return (await getStatusShared(companyId, userId)).status === 'open'
    } catch {
      return false
    }
  },
  // Misma cola por chat, deduplicación de doble clic y ruta unificada (turnos) que los demás envíos.
  send: async ({ to, buffer, fileName, mimetype, caption, companyId, userId, digest }) => {
    const { data, deduped } = await sendOnce(
      `send-file|${companyId}|${to}|${userId ?? ''}|${digest}|${caption ?? ''}`,
      () => uSendDocument(to, buffer, { fileName, caption, mimetype }, companyId, userId),
      to,
    )
    return { id: data.id, deduped }
  },
}))

/**
 * GET /api/whatsapp-web/groups
 * Lista los grupos (id JID + nombre) de la cuenta conectada.
 */
whatsappWebRouter.get('/groups', async (req, res) => {
  const companyId = (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/groups', 'GET', undefined, companyId ? { companyId, userId } : undefined)
    return res.status(r.status).json(r.data)
  }
  try {
    const groups = await listGroups(companyId, userId)
    res.json({ groups })
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudieron listar los grupos.' })
  }
})

/**
 * GET /api/whatsapp-web/resolve-invite?link=...
 * Devuelve el JID de un grupo a partir de su enlace/código de invitación.
 */
whatsappWebRouter.get('/resolve-invite', async (req, res) => {
  const link = (req.query.link as string) ?? ''
  const companyId = (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  if (!link) { res.status(400).json({ message: 'Parámetro "link" requerido.' }); return }
  try {
    const group = await resolveGroupInvite(link, companyId, userId)
    res.json(group)
  } catch (err) {
    res.status(502).json({ message: err instanceof Error ? err.message : 'No se pudo resolver el enlace del grupo.' })
  }
})

whatsappWebRouter.post('/logout', async (req, res) => {
  const companyId = (req.body?.companyId as string) || (req.query.companyId as string) || undefined
  const userId = reqUserId(req)
  resetUnifiedCache()
  if (await isUnifiedMode(companyId)) {
    const r = await forwardToTurnos('/logout', 'POST', { companyId, userId })
    return res.status(r.status).json(r.data)
  }
  try {
    await clearSession(companyId, userId)
    res.json({ message: 'Sesión cerrada. Escanea el QR para volver a conectar.' })
  } catch (err) {
    res.status(500).json({ message: err instanceof Error ? err.message : 'No se pudo cerrar la sesión.' })
  }
})
