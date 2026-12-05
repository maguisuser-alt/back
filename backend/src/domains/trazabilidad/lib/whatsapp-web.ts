/**
 * Cliente de WhatsApp Web vía Baileys (NO oficial — conexión por QR) para el
 * dominio TRAZABILIDAD.
 *
 * ⚠️ Esta vía automatiza WhatsApp Web y VIOLA los Términos de Servicio de
 * WhatsApp; el número conectado puede ser baneado. Úsese bajo responsabilidad
 * propia y preferiblemente con un número secundario.
 *
 * La CONEXIÓN ahora la gestiona el gestor ÚNICO compartido (`src/whatsapp`),
 * que aporta backoff, keep-alive y watchdog. Este archivo solo conserva las
 * firmas que consumen las rutas y aporta los envíos específicos de trazabilidad
 * (descarga robusta de imágenes, álbum, subida a GitHub).
 *
 * Está DESACTIVADO por defecto. Se activa con ENABLE_WHATSAPP_WEB=true.
 * La sesión se persiste en Mongo (colección `whatsapp_web_auth`) para
 * sobrevivir a los reinicios.
 */

import { WhatsAppSessionManager, toJid as toJidShared, type StartOptions } from '../../../whatsapp/session-manager.js'
import { getDb } from './mongodb.js'
import { toDirectImageUrl } from './image-url.js'
import { mapLimit } from './wa-message.js'

const MESSAGES_COLLECTION = 'whatsapp_messages'

const manager = new WhatsAppSessionManager({
  channel: 'trazabilidad',
  domain: 'trazabilidad',
  envFlag: 'ENABLE_WHATSAPP_WEB',
  authCollection: 'whatsapp_web_auth',
  disabledMessage: 'WhatsApp Web está desactivado (define ENABLE_WHATSAPP_WEB=true).',
  notConnectedMessage: 'WhatsApp Web no está conectado para esta empresa. Escanea el QR primero en Configuración.',
  persistInbound: async (m, companyId) => {
    await getDb().collection(MESSAGES_COLLECTION).insertOne({
      direction: 'inbound',
      channel: 'whatsapp-web',
      companyId,
      from: m.key.remoteJid ?? null,
      pushName: m.pushName ?? null,
      body: m.message?.conversation ?? m.message?.extendedTextMessage?.text ?? null,
      messageId: m.key.id ?? null,
      hasMedia: Boolean(m.message?.imageMessage || m.message?.videoMessage || m.message?.documentMessage),
      createdAt: new Date().toISOString(),
    })
  },
})

export function isWhatsAppWebEnabled(): boolean {
  return manager.isEnabled()
}

export function getStatus(companyId?: string, userId?: string) {
  return manager.getStatus(companyId, userId)
}

/** Estado considerando el otro servidor (si la sesión está abierta allá, "open"). */
export function getStatusShared(companyId?: string, userId?: string) {
  return manager.getStatusShared(companyId, userId)
}

/** Otro servidor tiene la sesión abierta (los envíos se le pasan a él). */
export function openElsewhere(companyId?: string, userId?: string) {
  return manager.openElsewhere(companyId, userId)
}

export function sessionKeyOf(companyId?: string, userId?: string): string {
  return manager.sessionKeyOf(companyId, userId)
}

export function hasOpenSocket(sessionKey: string): boolean {
  return manager.hasOpenSocket(sessionKey)
}

/** Sesiones con conexión abierta en este servidor. */
export function openSessionKeys(): string[] {
  return manager.openSessionKeys()
}

/** Espera la conexión (p. ej. antes del reintento final de fotos faltantes). */
export async function waitForConnection(companyId?: string, userId?: string, timeoutMs = 45_000): Promise<boolean> {
  try { await manager.waitForOpen(companyId, userId, timeoutMs); return true } catch { return false }
}

export function getQrDataUrl(companyId?: string, userId?: string): string | null {
  return manager.getQrDataUrl(companyId, userId)
}

/** Código de vinculación (pairing code) pendiente, o null. */
export function getPairingCode(companyId?: string, userId?: string): string | null {
  return manager.getPairingCode(companyId, userId)
}

/**
 * Solicita un código de vinculación para un número (alternativa al QR).
 * `phoneNumber` en formato internacional solo dígitos (p. ej. 573001234567).
 */
export async function requestPairingCode(
  companyId: string | undefined,
  userId: string | undefined,
  phoneNumber: string,
): Promise<string> {
  return manager.requestPairingCode(companyId, userId, phoneNumber)
}

/** Inicia (o reutiliza) la conexión con WhatsApp Web para una compañía/usuario. Idempotente. */
export async function startWhatsAppWeb(companyId?: string, userId?: string, opts?: StartOptions): Promise<void> {
  return manager.start(companyId, userId, opts)
}

/**
 * Watchdog: reconecta las sesiones que quedaron caídas y no fueron cerradas por
 * el usuario (logout). Se llama periódicamente desde el arranque del dominio.
 */
export function reconnectDroppedSessions(): Promise<void> {
  return manager.reconnectDroppedSessions()
}

/** Reanuda al arrancar el backend las sesiones que ya tenían credenciales guardadas. */
export function resumeSavedSessions(): Promise<void> {
  return manager.resumeSavedSessions()
}

/** Normaliza un destino a JID de WhatsApp. Acepta número (+57...) o JID (grupo @g.us). */
export const toJid = toJidShared

/** Envía texto a un número o grupo. */
export async function sendText(to: string, text: string, companyId?: string, userId?: string): Promise<{ id: string | null }> {
  const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, { text })
  return { id: res?.key?.id ?? null }
}

/**
 * Descarga una imagen a un Buffer con reintentos y validación de contenido.
 * En vez de dejar que Baileys haga el fetch interno (que falla de forma opaca
 * con ciertas URLs), traemos los bytes aquí: así validamos que sea una imagen
 * real y damos un error claro/logueable cuando no lo es.
 */
async function fetchImageBuffer(url: string, retries = 2): Promise<Buffer | null> {
  // Ya pedida por prefetchImages (envío de un registro): reutiliza esa descarga.
  const pre = prefetched.get(url)
  if (pre && Date.now() - pre.at < PREFETCH_TTL_MS) {
    const buf = await pre.promise
    if (buf) return buf
  }
  return downloadImage(url, retries)
}

/**
 * Descargas adelantadas de un registro: mientras sale el encabezado, las fotos
 * de todos los productos ya bajan en paralelo; al enviar cada álbum los bytes
 * están listos. Caché corta (5 min) y acotada para no retener memoria.
 */
const PREFETCH_TTL_MS = 5 * 60 * 1000
const PREFETCH_MAX = 200
const prefetched = new Map<string, { at: number; promise: Promise<Buffer | null> }>()

export function prefetchImages(urls: string[], concurrency = 6): void {
  const now = Date.now()
  for (const [k, v] of prefetched) if (now - v.at > PREFETCH_TTL_MS) prefetched.delete(k)
  const todo = [...new Set(urls)].filter((u) => !prefetched.has(u)).slice(0, Math.max(0, PREFETCH_MAX - prefetched.size))
  if (!todo.length) return
  // Cola con N descargas a la vez; cada URL obtiene su promesa de inmediato.
  let next = 0
  const resolvers = new Map<string, (b: Buffer | null) => void>()
  for (const u of todo) {
    prefetched.set(u, { at: now, promise: new Promise<Buffer | null>((r) => resolvers.set(u, r)) })
  }
  const worker = async () => {
    while (next < todo.length) {
      const u = todo[next++]
      let buf: Buffer | null = null
      try { buf = await downloadImage(u, 1) } catch { buf = null }
      resolvers.get(u)?.(buf)
      // Una descarga fallida no se recuerda: el envío lo reintenta normal.
      if (!buf) prefetched.delete(u)
    }
  }
  for (let i = 0; i < Math.min(concurrency, todo.length); i++) void worker()
}

async function downloadImage(url: string, retries = 2): Promise<Buffer | null> {
  const direct = toDirectImageUrl(url)
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(direct, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (OmmexTracer)' },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const ct = (res.headers.get('content-type') || '').toLowerCase()
      const buf = Buffer.from(await res.arrayBuffer())
      // Rechaza respuestas que claramente NO son imagen (HTML de login/404 de
      // Drive, páginas de error), que son las que rompían el envío.
      const looksHtml = ct.includes('text/html') || buf.slice(0, 15).toString('utf8').trim().toLowerCase().startsWith('<!doctype')
      if (looksHtml || buf.length < 100) throw new Error(`contenido no-imagen (${ct || 'desconocido'}, ${buf.length}B)`)
      return buf
    } catch (err) {
      console.warn(`[whatsapp:trazabilidad] fetch imagen falló (intento ${attempt + 1}/${retries + 1}) ${direct}:`, err instanceof Error ? err.message : err)
      if (attempt < retries) await new Promise((r) => setTimeout(r, (attempt + 1) * 1000))
    }
  }
  return null
}

/** Envía una imagen (desde Buffer o URL) a un número o grupo, con caption opcional. */
export async function sendImage(to: string, image: Buffer | string, caption?: string, companyId?: string, userId?: string): Promise<{ id: string | null }> {
  // Si es URL, descargamos los bytes nosotros (robusto) antes de enviar; si
  // falla la descarga, caemos al método anterior (Baileys hace el fetch) para
  // no perder el caso en que la URL sí sea descargable solo por Baileys.
  let img: { url: string } | Buffer
  if (typeof image === 'string') {
    const buf = await fetchImageBuffer(image)
    img = buf ?? { url: toDirectImageUrl(image) }
  } else {
    img = image
  }
  const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, { image: img, caption })
  return { id: res?.key?.id ?? null }
}

/** Envía un audio (desde Buffer o URL) a un número o grupo. */
export async function sendAudio(to: string, audio: Buffer | string, companyId?: string, mimetype?: string, userId?: string): Promise<{ id: string | null }> {
  const aud = typeof audio === 'string' ? { url: audio } : audio
  const m = (mimetype || '').toLowerCase()
  const url = typeof audio === 'string' ? audio : ''

  const looksOgg = m.includes('ogg') || m.includes('opus') || /\.ogg(\?|$)/i.test(url)
  const looksMp4 = m.includes('mp4') || m.includes('m4a') || /\.(m4a|mp4)(\?|$)/i.test(url)
  const looksWebm = m.includes('webm') || /\.webm(\?|$)/i.test(url)

  if (looksOgg || looksMp4) {
    const finalMime = looksMp4 ? 'audio/mp4' : 'audio/ogg; codecs=opus'
    const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, { audio: aud, mimetype: finalMime, ptt: true })
    return { id: res?.key?.id ?? null }
  }

  if (looksWebm || !looksOgg) {
    const fileName = `audio.${looksWebm ? 'webm' : 'bin'}`
    const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, {
      document: aud,
      fileName,
      mimetype: m || 'audio/webm',
      caption: '🎤 Audio',
    })
    return { id: res?.key?.id ?? null }
  }

  const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, { audio: aud, mimetype: 'audio/ogg; codecs=opus', ptt: true })
  return { id: res?.key?.id ?? null }
}

/** Envía un documento (desde Buffer o URL) a un número o grupo, con nombre y caption opcionales. */
export async function sendDocument(
  to: string,
  document: Buffer | string,
  opts: { fileName?: string; caption?: string; mimetype?: string } = {},
  companyId?: string,
  userId?: string,
): Promise<{ id: string | null }> {
  const doc = typeof document === 'string' ? { url: document } : document
  const docMessage: Record<string, unknown> = { document: doc, fileName: opts.fileName ?? 'documento' }
  if (opts.caption) docMessage.caption = opts.caption
  if (opts.mimetype) docMessage.mimetype = opts.mimetype
  const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, docMessage)
  return { id: res?.key?.id ?? null }
}

/**
 * Álbum NATIVO de WhatsApp: primero un mensaje `albumMessage` con el número de
 * fotos esperado, y luego cada foto asociada a él (`albumParentKey` →
 * messageAssociation MEDIA_ALBUM). WhatsApp lo muestra como UNA burbuja con
 * cuadrícula y el texto debajo.
 *
 * Devuelve null si el mensaje padre falla (no se envió nada → el llamador usa
 * el envío secuencial). Si alguna foto falla después, NO se reenvía en modo
 * secuencial para no duplicar fotos: se devuelve lo que sí salió y cuáles
 * faltaron (`failed`, posiciones dentro de `buffers`).
 */
async function sendNativeAlbum(
  to: string,
  buffers: Buffer[],
  caption: string | undefined,
  companyId?: string,
  userId?: string,
): Promise<{ id: string | null; count: number; failed: number[] } | null> {
  let parentKey: { id?: string | null } | undefined
  try {
    const parent = await manager.sendContent<{ key: { id?: string | null } }>(companyId, userId, to, {
      album: { expectedImageCount: buffers.length },
    })
    parentKey = parent?.key
  } catch (err) {
    console.error('[whatsapp:trazabilidad] Álbum nativo: falló el mensaje padre, se usa envío secuencial:', err instanceof Error ? err.message : err)
    return null
  }
  if (!parentKey) return null

  let count = 0
  let captionSent = false
  const sent = new Set<number>()
  const sendOne = async (i: number): Promise<boolean> => {
    // El texto va en la PRIMERA foto que sale (WhatsApp lo muestra bajo la
    // cuadrícula). Antes iba fijo en la foto 0: si esa fallaba se perdían los
    // datos del producto.
    const withCaption = Boolean(caption) && !captionSent
    try {
      await manager.sendContent(companyId, userId, to, {
        image: buffers[i],
        albumParentKey: parentKey,
        ...(withCaption ? { caption } : {}),
      })
      count++
      sent.add(i)
      if (withCaption) captionSent = true
      return true
    } catch (err) {
      console.error(`[whatsapp:trazabilidad] Álbum nativo: fallo al enviar la foto ${i}:`, err instanceof Error ? err.message : err)
      return false
    }
  }
  const failedFirst: number[] = []
  for (let i = 0; i < buffers.length; i++) {
    if (!(await sendOne(i))) failedFirst.push(i)
    if (i < buffers.length - 1) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  // Segunda pasada para las que fallaron: antes espera a que la conexión vuelva.
  if (failedFirst.length) {
    await manager.waitForOpen(companyId, userId, 35_000).catch(() => null)
    for (const i of failedFirst) { await sendOne(i); await new Promise((resolve) => setTimeout(resolve, 300)) }
  }
  const failed = buffers.map((_, i) => i).filter((i) => !sent.has(i))
  if (count === 0) throw Object.assign(new Error('No se pudo enviar ninguna foto del álbum. Revisa la conexión de WhatsApp.'), { failed })
  // Ninguna foto llevó el texto: se manda aparte para no perder los datos.
  if (caption && !captionSent) {
    try { await manager.sendContent(companyId, userId, to, { text: caption }) } catch (err) {
      console.error('[whatsapp:trazabilidad] No se pudo enviar el texto del álbum:', err instanceof Error ? err.message : err)
    }
  }
  return { id: parentKey.id ?? null, count, failed }
}

/**
 * Envía varias imágenes como un ÁLBUM (agrupadas, como una galería en WhatsApp)
 * con un único texto (caption) que aparece una sola vez al final del grupo.
 *
 * Devuelve `failed`: posiciones (dentro de `images`) de las fotos que NO
 * salieron, para poder reenviar solo esas.
 */
export async function sendAlbum(
  to: string,
  images: Array<string | Buffer>,
  caption?: string,
  companyId?: string,
  userId?: string,
): Promise<{ id: string | null; count: number; failed: number[] }> {
  if (images.length === 0) return { id: null, count: 0, failed: [] }

  // 0. Espera a que la conexión esté abierta (reconexión incluida) antes de
  //    enviar; si tras el margen sigue caída, lanza un error claro con guía.
  await manager.waitForOpen(companyId, userId)

  // 1. Descarga las imágenes a Buffer EN PARALELO (4 a la vez). Las que fallan
  //    se reintentan una vez más; si aun así no bajan quedan como faltantes.
  const fetched = await mapLimit(images, 4, (im) => (typeof im === 'string' ? fetchImageBuffer(im) : Promise.resolve(im)))
  for (let i = 0; i < images.length; i++) {
    const im = images[i]
    if (!fetched[i] && typeof im === 'string') {
      fetched[i] = await fetchImageBuffer(im, 1)
      if (!fetched[i]) console.error(`[whatsapp:trazabilidad] Imagen ${i} del álbum omitida: no se pudo descargar ${im}`)
    }
  }
  // Posición original de cada imagen descargada.
  const origin: number[] = []
  const buffers: Buffer[] = []
  fetched.forEach((b, i) => { if (b) { origin.push(i); buffers.push(b) } })
  const notDownloaded = images.map((_, i) => i).filter((i) => !fetched[i])
  if (buffers.length === 0) {
    // Sin fotos que mandar: al menos el texto (datos del producto) no se pierde.
    if (caption) {
      try { await manager.sendContent(companyId, userId, to, { text: caption }) } catch { /* se informa abajo */ }
    }
    return { id: null, count: 0, failed: notDownloaded }
  }
  const toOriginal = (idx: number[]) => [...notDownloaded, ...idx.map((i) => origin[i])].sort((a, b) => a - b)

  // 1b. Álbum NATIVO: una sola burbuja con cuadrícula, "+N" y el texto debajo.
  //     Si el mensaje padre no se puede enviar, no se envió nada y se sigue con
  //     el envío secuencial. WHATSAPP_NATIVE_ALBUM=false lo apaga.
  if (process.env.WHATSAPP_NATIVE_ALBUM !== 'false' && buffers.length >= 2) {
    try {
      const native = await sendNativeAlbum(to, buffers, caption, companyId, userId)
      if (native) return { id: native.id, count: native.count, failed: toOriginal(native.failed) }
    } catch (err) {
      const failed = (err as { failed?: number[] }).failed
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { failed: toOriginal(failed ?? buffers.map((_, i) => i)) })
    }
  }

  // 2. Envío SECUENCIAL: cada imagen como un mensaje de imagen independiente,
  //    todas sin texto (WhatsApp deja fuera de la cuadrícula las que llevan
  //    texto); el texto va justo después.
  let firstId: string | null = null
  let count = 0
  const sent = new Set<number>()
  const sendImg = async (i: number): Promise<boolean> => {
    try {
      const res = await manager.sendContent<{ key: { id: string } }>(companyId, userId, to, { image: buffers[i] })
      if (count === 0) firstId = res?.key?.id ?? null
      count++
      sent.add(i)
      return true
    } catch (err) {
      console.error(`[whatsapp:trazabilidad] Fallo al enviar imagen ${i} del grupo:`, err instanceof Error ? err.message : err)
      return false
    }
  }
  const retryLater: number[] = []
  for (let i = 0; i < buffers.length; i++) {
    if (!(await sendImg(i))) retryLater.push(i)
    if (i < buffers.length - 1) await new Promise((resolve) => setTimeout(resolve, buffers.length > 5 ? 250 : 350))
  }
  // Segunda pasada para las que fallaron, cuando la conexión haya vuelto.
  if (retryLater.length) {
    await manager.waitForOpen(companyId, userId, 35_000).catch(() => null)
    for (const i of retryLater) { await sendImg(i); await new Promise((resolve) => setTimeout(resolve, 300)) }
  }
  const failed = toOriginal(buffers.map((_, i) => i).filter((i) => !sent.has(i)))
  // Si no se pudo enviar NINGUNA imagen es un fallo real.
  if (count === 0) throw Object.assign(new Error('No se pudo enviar ninguna foto del grupo. Revisa la conexión de WhatsApp.'), { failed })
  // Texto inmediatamente después del grupo de fotos.
  if (caption) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    try {
      await manager.sendContent(companyId, userId, to, { text: caption })
    } catch (err) {
      console.error('[whatsapp:trazabilidad] No se pudo enviar el texto del álbum:', err instanceof Error ? err.message : err)
    }
  }
  return { id: firstId, count, failed }
}

/**
 * Sube una imagen a GitHub (raw.githubusercontent.com) y la envía por WhatsApp.
 * @param to      número (+57...) o JID de grupo (xxxx@g.us)
 * @param image   Buffer o base64 de la imagen
 * @param caption texto que acompaña la imagen
 * @param opts    path/fileName dentro del repo de GitHub
 */
export async function sendImageFromGitHub(
  to: string,
  image: Buffer | string,
  caption?: string,
  opts: { path?: string; fileName?: string } = {},
  companyId?: string,
  userId?: string,
): Promise<{ id: string | null; rawUrl: string }> {
  const sock = await manager.waitForOpen(companyId, userId)
  const { uploadImageToGitHub } = await import('./github-storage.js')
  const { rawUrl } = await uploadImageToGitHub(image, { path: opts.path || 'whatsapp', fileName: opts.fileName })
  const res = await sock.sendMessage(toJid(to), { image: { url: rawUrl }, caption })
  return { id: res?.key?.id ?? null, rawUrl }
}

/** Lista los grupos a los que pertenece la cuenta: { id (JID), name }. */
export async function listGroups(companyId?: string, userId?: string): Promise<Array<{ id: string; name: string }>> {
  const sock = await manager.waitForOpen(companyId, userId)
  const groups = await sock.groupFetchAllParticipating()
  return Object.values(groups).map((g) => ({ id: g.id, name: g.subject || g.id }))
}

/**
 * Resuelve un enlace/código de invitación de grupo a su JID (y nombre).
 * Acepta la URL completa (https://chat.whatsapp.com/XXXX) o solo el código.
 */
export async function resolveGroupInvite(linkOrCode: string, companyId?: string, userId?: string): Promise<{ id: string; name: string }> {
  const sock = await manager.waitForOpen(companyId, userId)
  const code = (linkOrCode || '').trim().replace(/^https?:\/\/chat\.whatsapp\.com\//i, '').replace(/\/+$/, '')
  const meta = await sock.groupGetInviteInfo(code)
  return { id: meta.id, name: meta.subject || meta.id }
}

/** Cierra la sesión y borra las credenciales de una compañía/usuario (fuerza nuevo QR). */
export async function clearSession(companyId?: string, userId?: string): Promise<void> {
  return manager.clearSession(companyId, userId)
}
