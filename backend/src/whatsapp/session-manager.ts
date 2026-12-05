/**
 * Gestor ÚNICO de sesiones de WhatsApp Web (Baileys) para todos los dominios.
 *
 * Antes cada producto tenía su propia copia del cliente de Baileys, con
 * comportamientos de reconexión distintos. Este gestor unifica esa lógica y la
 * mejora:
 *   - Backoff creciente en la reconexión (2s→5s→10s→20s→30s).
 *   - keep-alive periódico y tiempo de conexión amplio (menos desvinculaciones).
 *   - Manejo explícito de `loggedOut` (no reconectar) y `connectionReplaced`.
 *   - Watchdog (`reconnectDroppedSessions`) y reanudación al arrancar.
 *   - Reintentos y espera de reconexión antes de cada envío.
 *
 * Cada dominio instancia su propio gestor con su configuración (canal, base de
 * datos, colección de sesión y de mensajes, variable de entorno que lo habilita
 * y persistencia de mensajes entrantes). Los nombres de colección y de base de
 * datos NO cambian: es una unificación de CÓDIGO.
 */

import { Boom } from '@hapi/boom'
import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  type WASocket,
  type WAMessage,
} from '@whiskeysockets/baileys'
import QRCode from 'qrcode'
import pino from 'pino'
import { getDb, type Domain } from '../core/mongo.js'
import { useMongoAuthState, listSavedSessionKeys, isLinked } from './auth-mongo.js'
import { isWhatsAppRelay } from './relay.js'
import { createLeaseClient, defaultIdentity, LEASE_RENEW_MS, mongoLeaseStore, type LeaseClient } from './session-lease.js'

/** Identidad de este proceso para el permiso de sesión (una por proceso). */
const LEASE_IDENTITY = defaultIdentity()

/** Errores de conexión caída: hay que reconectar, no reintentar sobre el mismo socket. */
export function isConnectionError(err: unknown): boolean {
  const code = (err as Boom | undefined)?.output?.statusCode
  if (code === 408 || code === 428 || code === 440 || code === 503) return true
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /connection (closed|lost|terminated)|timed out|stream errored|socket.*(closed|hang up)|not open|ECONNRESET|EPIPE/i.test(msg)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Logger silencioso para Baileys (evita ruido en consola y errores de logger faltante).
const waLogger = pino({ level: 'silent' })

export type ConnStatus = 'disconnected' | 'connecting' | 'qr' | 'open'

export interface SessionStatus {
  status: ConnStatus
  hasQr: boolean
  /** true si hay un código de vinculación (pairing code) pendiente. */
  hasPairingCode: boolean
  /** Código de vinculación pendiente, o null. */
  pairingCode: string | null
  error: string | null
  /** true/false si ya se sabe si la sesión está vinculada a un teléfono (undefined: aún no se cargó). */
  linked?: boolean
}

export interface SessionManagerOptions {
  /** Etiqueta del canal (para logs), p. ej. 'trazabilidad' o 'turnos'. */
  channel: string
  /** Dominio de Mongo: determina la base para la sesión y los mensajes. */
  domain: Domain
  /** Variable de entorno que habilita este canal (p. ej. ENABLE_WHATSAPP_WEB). */
  envFlag: string
  /** Colección donde se persiste la sesión de Baileys. */
  authCollection: string
  /** Mensaje de error cuando el canal está desactivado. */
  disabledMessage: string
  /** Mensaje de error cuando no hay conexión abierta. */
  notConnectedMessage: string
  /** Persiste un mensaje entrante (campos específicos de cada dominio). */
  persistInbound: (msg: WAMessage, companyId: string | null) => Promise<void>
}

interface State {
  sock: WASocket | null
  status: ConnStatus
  qrDataUrl: string | null
  lastError: string | null
  starting: boolean
  /** Intentos de reconexión consecutivos (para backoff). Se resetea al abrir. */
  reconnectAttempts: number
  /** true si el usuario cerró sesión a propósito (no auto-reconectar). */
  loggedOut: boolean
  /** Código de vinculación (pairing code) pendiente, si se solicitó uno. */
  pairingCode: string | null
  /** Número (solo dígitos) para el que se solicitó el pairing code. */
  pairingPhone: string | null
  /** Vinculada a un teléfono (se sabe al cargar las credenciales). */
  linked?: boolean
  /** El usuario está vinculando (pidió QR o código) hasta este momento. */
  linkUntil?: number
  /** Otro servidor tiene la sesión (host), o null. */
  remoteHolder?: string | null
  /** No volver a pedir el permiso antes de este momento (se cedió al otro servidor). */
  yieldUntil?: number
  /** Envíos en curso y último envío (no se cede la sesión mientras se envía). */
  activeSends?: number
  lastSendAt?: number
}

/**
 * Versión de WhatsApp Web con la que se conecta. WhatsApp rechaza versiones
 * viejas ANTES de mostrar el QR (no se podía vincular). Antes se pedía a un
 * archivo de GitHub de Baileys que ya no existe (404) y siempre se usaba la
 * versión incluida en la librería. Ahora se consulta a web.whatsapp.com
 * (caché de 6 h); si falla, se usa la incluida en Baileys (sin `version`).
 */
type WaVersion = [number, number, number]
let waVersionCache: { version: WaVersion | null; at: number } | null = null
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000
async function resolveWaVersion(): Promise<WaVersion | null> {
  if (waVersionCache && Date.now() - waVersionCache.at < WA_VERSION_TTL_MS) return waVersionCache.version
  let version: WaVersion | null = null
  try {
    const r = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(8_000) } as never)
    if (r.isLatest) version = r.version as WaVersion
  } catch { /* se usa la incluida */ }
  waVersionCache = { version, at: Date.now() }
  console.log(`[whatsapp] Versión de WhatsApp Web: ${version ? version.join('.') : 'la incluida en Baileys'}`)
  return version
}

/** Opciones de arranque de una sesión. */
export interface StartOptions {
  /**
   * Solo conectar si la sesión ya está vinculada (tiene credenciales de un
   * teléfono). Lo usan las reconexiones automáticas, el watchdog y la
   * reanudación al arrancar: antes abrían sockets de QR para sesiones nunca
   * vinculadas y los reabrían en bucle cada vez que el QR vencía, ocupando
   * memoria y permisos sin que nadie estuviera escaneando.
   */
  onlyIfLinked?: boolean
  /** Reintento interno durante la vinculación: no alarga la ventana. */
  keepLinkWindow?: boolean
}

/** Tiempo durante el que se regeneran QR vencidos mientras el usuario vincula. */
const LINK_WINDOW_MS = 3 * 60_000

/** Backoff creciente para reconexión (ms): 2s, 5s, 10s, 20s, 30s (tope). */
function reconnectDelay(attempts: number): number {
  const steps = [2000, 5000, 10000, 20000, 30000]
  return steps[Math.min(attempts, steps.length - 1)]
}

/** Normaliza un destino a JID de WhatsApp. Acepta número (+57...) o JID (grupo @g.us). */
export function toJid(input: string): string {
  const t = (input || '').trim()
  if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net')) return t
  const digits = t.replace(/[^\d]/g, '')
  return `${digits}@s.whatsapp.net`
}

/**
 * Normaliza un número de teléfono a solo dígitos, en formato internacional.
 * Baileys exige el número sin `+`, espacios ni guiones (p. ej. `573001234567`).
 */
export function normalizePhoneNumber(input: string): string {
  return (input || '').replace(/[^\d]/g, '')
}

export class WhatsAppSessionManager {
  private readonly opts: SessionManagerOptions
  /**
   * Sesiones por usuario dentro de la compañía (multi-tenant).
   * Clave = `companyId::userId` (o solo `companyId` si no hay usuario, o
   * `'default'` si tampoco hay compañía).
   */
  private readonly sessions = new Map<string, State>()
  /** Permiso por sesión: solo un servidor conecta a la vez (ver session-lease.ts). */
  private readonly lease: LeaseClient
  private heartbeat: ReturnType<typeof setInterval> | null = null
  /** Sockets cedidos al otro servidor: sus escrituras de credenciales se descartan. */
  private readonly retired = new WeakSet<WASocket>()

  constructor(opts: SessionManagerOptions) {
    this.opts = opts
    this.lease = createLeaseClient(
      mongoLeaseStore(async () => (await getDb(opts.domain)).collection('wa_session_leases') as never),
      LEASE_IDENTITY,
    )
  }

  private leaseKey(key: string): string {
    return `${this.opts.domain}:${this.opts.authCollection}:${key}`
  }

  /** Clave de sesión (companyId::userId) para relacionar envíos con su dueño. */
  sessionKeyOf(companyId?: string, userId?: string): string {
    return this.key(companyId, userId)
  }

  /** Sesiones con conexión abierta en ESTE servidor. */
  openSessionKeys(): string[] {
    return [...this.sessions.entries()].filter(([, S]) => S.sock && S.status === 'open').map(([k]) => k)
  }

  /** true si ESTE servidor tiene la sesión abierta. */
  hasOpenSocket(sessionKey: string): boolean {
    const S = this.sessions.get(sessionKey)
    return Boolean(S?.sock && S.status === 'open')
  }

  /** Otro servidor tiene la sesión y está conectado (para pasarle el envío). */
  async openElsewhere(companyId?: string, userId?: string): Promise<{ host: string } | null> {
    const key = this.key(companyId, userId)
    if (this.hasOpenSocket(key)) return null
    const holder = await this.lease.heldElsewhere(this.leaseKey(key))
    return holder && holder.connStatus === 'open' ? { host: holder.host } : null
  }

  /**
   * Estado considerando el otro servidor: si la sesión está abierta allá, se
   * informa "open" (antes este servidor decía "desconectado" y pedía QR).
   */
  async getStatusShared(companyId?: string, userId?: string): Promise<SessionStatus & { remote?: boolean; server?: string }> {
    const local = this.getStatus(companyId, userId)
    const S = this.state(companyId, userId)
    if (S.sock || S.loggedOut) return local
    const holder = await this.lease.heldElsewhere(this.leaseKey(this.key(companyId, userId)))
    if (!holder) return local
    return { ...local, status: holder.connStatus === 'open' ? 'open' : 'connecting', error: null, remote: true, server: holder.host }
  }

  /** Renueva los permisos cada 20 s y suelta la sesión si el otro servidor la pidió. */
  private ensureHeartbeat(): void {
    if (this.heartbeat) return
    this.heartbeat = setInterval(() => { void this.renewLeases() }, LEASE_RENEW_MS)
    this.heartbeat.unref?.()
  }

  private async renewLeases(): Promise<void> {
    for (const [key, S] of this.sessions) {
      if (!S.sock) continue
      const busy = (S.activeSends ?? 0) > 0 || Date.now() - (S.lastSendAt ?? 0) < 30_000
      const r = await this.lease.renew(this.leaseKey(key), busy, S.status)
      if (r === 'ok') continue
      // Otro servidor tiene o pidió la sesión: se cierra la conexión de aquí
      // SIN cerrar sesión (las credenciales siguen sirviendo allá).
      const sock = S.sock
      // Desde aquí este socket ya no puede escribir credenciales: el otro
      // servidor las está usando y una escritura tardía de aquí las pisaría
      // con datos viejos (causa de desvinculaciones: WhatsApp invalida el
      // dispositivo cuando las claves no cuadran).
      this.retired.add(sock)
      S.sock = null
      S.status = 'disconnected'
      S.remoteHolder = 'otro servidor'
      S.lastError = 'WhatsApp pasó al otro servidor.'
      S.yieldUntil = Date.now() + 90_000
      try { sock?.end(undefined) } catch { /* ya cerrado */ }
      if (r === 'yield') await this.lease.release(this.leaseKey(key))
      console.warn(`[whatsapp:${this.opts.channel}] Sesión ${key} cedida al otro servidor (${r}).`)
    }
  }

  /** Cierra un socket que quedó roto y abre uno nuevo enseguida (mismo permiso). */
  private restartSocket(key: string, sock: WASocket): void {
    const S = this.sessions.get(key)
    if (!S || S.sock !== sock) return
    S.sock = null
    S.status = 'disconnected'
    try { sock.end(undefined) } catch { /* ya cerrado */ }
    void this.start(key, undefined, { onlyIfLinked: true }).catch(() => { /* el watchdog reintenta */ })
  }

  /** true si el canal está habilitado por variable de entorno. */
  isEnabled(): boolean {
    return process.env[this.opts.envFlag] === 'true'
  }

  /**
   * Normaliza compañía + usuario a una clave de sesión estable.
   *
   * La sesión de WhatsApp se guarda POR USUARIO dentro de la compañía
   * (`companyId::userId`), de modo que cada persona vincula su propio número.
   * Si no se indica usuario se conserva la clave por compañía (compatibilidad
   * con las sesiones ya vinculadas a nivel empresa).
   */
  private key(companyId?: string, userId?: string): string {
    const c = (companyId ?? '').trim()
    const u = (userId ?? '').trim()
    if (c && u) return `${c}::${u}`
    return c || 'default'
  }

  /** Obtiene (o crea) el State de una compañía/usuario. */
  private state(companyId?: string, userId?: string): State {
    const key = this.key(companyId, userId)
    let st = this.sessions.get(key)
    if (!st) {
      st = { sock: null, status: 'disconnected', qrDataUrl: null, lastError: null, starting: false, reconnectAttempts: 0, loggedOut: false, pairingCode: null, pairingPhone: null }
      this.sessions.set(key, st)
    }
    return st
  }

  getStatus(companyId?: string, userId?: string): SessionStatus {
    const S = this.state(companyId, userId)
    return {
      status: S.status,
      hasQr: Boolean(S.qrDataUrl),
      hasPairingCode: Boolean(S.pairingCode),
      pairingCode: S.pairingCode,
      error: S.lastError,
      linked: S.linked,
    }
  }

  getQrDataUrl(companyId?: string, userId?: string): string | null {
    return this.state(companyId, userId).qrDataUrl
  }

  /** Código de vinculación pendiente de una compañía/usuario (o null). */
  getPairingCode(companyId?: string, userId?: string): string | null {
    return this.state(companyId, userId).pairingCode
  }

  /**
   * Solicita un código de vinculación (pairing code) para un número de teléfono.
   *
   * Es la alternativa al QR: el código (alfanumérico, p. ej. `ABCD-1234`) se
   * ingresa en el teléfono desde WhatsApp → Dispositivos vinculados → Vincular
   * con número de teléfono. El `phoneNumber` debe venir en formato internacional
   * y solo dígitos (p. ej. `573001234567`); aquí se normaliza por si acaso.
   */
  async requestPairingCode(
    companyId: string | undefined,
    userId: string | undefined,
    phoneNumber: string,
    customCode?: string,
  ): Promise<string> {
    if (!this.isEnabled()) throw new Error(this.opts.disabledMessage)
    const phone = normalizePhoneNumber(phoneNumber)
    if (phone.length < 8) {
      throw new Error('Número de teléfono inválido. Usa el formato internacional sin "+" (p. ej. 573001234567).')
    }

    const S = this.state(companyId, userId)
    if (S.status === 'open') {
      throw new Error('Esta sesión ya está vinculada. Desvincúlala antes de generar un nuevo código.')
    }

    // Baileys exige un socket creado (aún sin vincular) para pedir el código.
    // `start` es idempotente: reutiliza el socket si ya se había iniciado.
    if (!S.sock) await this.start(companyId, userId)
    const sock = S.sock
    if (!sock) throw new Error('No se pudo iniciar la conexión con WhatsApp. Reintenta en unos segundos.')

    // `requestPairingCode` envía un nodo por el WebSocket; si el WS aún no está
    // abierto, Baileys lanza "Connection Closed". Esperamos a que el socket esté
    // listo (señal: ya emitió el QR, es decir, el WS está abierto) antes de pedir
    // el código. Si se abre del todo, la sesión ya estaba vinculada.
    const start = Date.now()
    while (Date.now() - start < 20_000) {
      // Relee el estado real en cada vuelta (el socket puede abrirse durante la
      // espera); así refleja cambios ocurridos fuera de este flujo.
      const status = this.state(companyId, userId).status
      if (status === 'open') {
        throw new Error('Esta sesión ya está vinculada. Desvincúlala antes de generar un nuevo código.')
      }
      if (status === 'qr') break
      if (!S.sock) throw new Error('La conexión con WhatsApp se cerró. Reintenta.')
      await new Promise((r) => setTimeout(r, 300))
    }
    if (S.status !== 'qr') {
      throw new Error('WhatsApp no respondió a tiempo. Reintenta en unos segundos.')
    }

    const code = await sock.requestPairingCode(phone, customCode)
    S.pairingCode = code
    S.pairingPhone = phone
    S.lastError = null
    return code
  }

  /** Inicia (o reutiliza) la conexión con WhatsApp Web para una compañía/usuario. Idempotente. */
  async start(companyId?: string, userId?: string, opts: StartOptions = {}): Promise<void> {
    if (!this.isEnabled()) throw new Error(this.opts.disabledMessage)
    const key = this.key(companyId, userId)
    const S = this.state(companyId, userId)
    // Servidor de respaldo en modo reenvío: nunca abre WhatsApp aquí.
    if (isWhatsAppRelay()) { S.lastError = 'WhatsApp se atiende en el servidor principal.'; return }
    // Arranque pedido por el usuario (no automático): abre la ventana de
    // vinculación, durante la cual un QR vencido o un corte se reintentan solos.
    if (!opts.onlyIfLinked && !opts.keepLinkWindow) S.linkUntil = Date.now() + LINK_WINDOW_MS
    if (S.sock && (S.status === 'open' || S.status === 'connecting' || S.status === 'qr')) return
    if (S.starting) return
    S.starting = true

    try {
      // Un solo servidor por sesión: si el otro la tiene, no se conecta aquí
      // (conectarse a la vez cerraba la conexión del otro y fallaban las fotos).
      if ((S.yieldUntil ?? 0) > Date.now()) return
      const got = await this.lease.acquire(this.leaseKey(key))
      if (!got.ok && got.unavailable) {
        S.lastError = 'No se pudo comprobar la sesión de WhatsApp. Reintentando…'
        return
      }
      if (!got.ok) {
        S.remoteHolder = got.holder?.host ?? 'otro servidor'
        S.lastError = `WhatsApp está activo en ${S.remoteHolder}.`
        // Se pidió la sesión al otro servidor: volver a intentar cuando la suelte.
        if (got.handoffRequested) setTimeout(() => { if (!S.sock && !S.loggedOut) void this.start(key, undefined, { onlyIfLinked: true }).catch(() => {}) }, 25_000)
        return
      }
      S.remoteHolder = null
      this.ensureHeartbeat()

      const { state, saveCreds } = await useMongoAuthState(this.opts.domain, this.opts.authCollection, key)
      S.linked = isLinked(state.creds)
      if (opts.onlyIfLinked && !S.linked) {
        // Nunca vinculada: no se abre un socket de QR que nadie va a escanear.
        await this.lease.release(this.leaseKey(key))
        return
      }
      const version = await resolveWaVersion()

      // Escrituras de claves/credenciales solo mientras este socket sea el
      // dueño de la sesión (ver `retired`).
      let sock: WASocket | null = null
      const writable = () => !sock || !this.retired.has(sock)
      const guardedKeys = {
        get: state.keys.get,
        set: async (data: Parameters<typeof state.keys.set>[0]) => { if (writable()) await state.keys.set(data) },
      }

      sock = makeWASocket({
        ...(version ? { version } : {}),
        // Caché en memoria de las claves de Signal: menos idas a Mongo por cada
        // mensaje (antes cada envío hacía decenas de lecturas y, con la base
        // lenta, el socket vencía por tiempo y se cerraba).
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(guardedKeys, waLogger as never) },
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        logger: waLogger as never,
        // Keep-alive: envía un "ping" periódico para que WhatsApp no cierre la
        // conexión por inactividad (principal causa de desvinculaciones).
        keepAliveIntervalMs: 20_000,
        // Más tolerancia a redes lentas/intermitentes antes de dar por caída la
        // conexión (evita cierres prematuros que forzaban re-escanear el QR).
        connectTimeoutMs: 60_000,
        retryRequestDelayMs: 1_000,
      })
      S.sock = sock
      S.status = 'connecting'
      S.lastError = null
      S.loggedOut = false

      sock.ev.on('creds.update', () => { if (writable()) void saveCreds() })

      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update
        // Evento de un socket viejo (ya reemplazado o cedido): se ignora. Antes
        // su "close" borraba el socket NUEVO y dejaba la sesión a medias.
        if (S.sock !== sock) return
        if (connection === 'open') {
          void this.lease.renew(this.leaseKey(key), true, 'open')
        }
        if (qr) {
          S.status = 'qr'
          QRCode.toDataURL(qr).then((url) => { S.qrDataUrl = url }).catch(() => { /* noop */ })
        }
        if (connection === 'open') {
          void this.logEvent(key, 'open')
          S.status = 'open'
          S.qrDataUrl = null
          // El código de vinculación ya se usó (o dejó de ser necesario): limpiar.
          S.pairingCode = null
          S.pairingPhone = null
          S.lastError = null
          S.reconnectAttempts = 0 // reconexión exitosa → reinicia el backoff
          S.linked = true
          S.linkUntil = 0
        }
        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
          S.status = 'disconnected'
          S.sock = null
          S.starting = false
          void this.logEvent(key, 'close', statusCode, lastDisconnect?.error)

          // Sesión que nunca llegó a vincularse (el QR o el código vencieron
          // sin escanear): no se reabre sola. Se genera otro cuando el usuario
          // vuelva a pedirlo desde la app.
          S.linked = isLinked(state.creds)
          if (!S.linked) {
            S.qrDataUrl = null
            if ((S.linkUntil ?? 0) > Date.now()) {
              // El usuario sigue vinculando: QR vencido o corte → otro QR.
              S.lastError = null
              setTimeout(() => { if (!S.sock && (S.linkUntil ?? 0) > Date.now()) void this.start(key, undefined, { keepLinkWindow: true }).catch(() => {}) }, 2_000)
              return
            }
            S.pairingCode = null
            S.lastError = 'El QR venció. Pulsa «Conectar» para generar otro.'
            void this.lease.release(this.leaseKey(key))
            return
          }

          // loggedOut: el usuario cerró sesión desde el teléfono → NO reconectar,
          // limpiar credenciales y pedir nuevo QR.
          if (statusCode === DisconnectReason.loggedOut) {
            S.loggedOut = true
            S.linked = false
            S.lastError = 'WhatsApp cerró la sesión desde el teléfono. Vuelve a vincular.'
            void this.clearSession(key)
            return
          }

          // connectionReplaced: otra instancia tomó la sesión. Reconectar en
          // bucle la pisaría una y otra vez; esperamos y reintentamos con más
          // margen, sin bucle agresivo.
          if (statusCode === DisconnectReason.connectionReplaced) {
            S.lastError = 'Conexión reemplazada por otra sesión. Reintentando…'
            S.reconnectAttempts = Math.min(S.reconnectAttempts + 1, 10)
            setTimeout(() => { if (!S.loggedOut && !S.sock) void this.start(key, undefined, { onlyIfLinked: true }).catch(() => {}) }, 15_000)
            return
          }

          // Resto de cierres (red caída, restartRequired, timedOut, 515…):
          // reconexión automática con backoff creciente.
          S.reconnectAttempts = Math.min(S.reconnectAttempts + 1, 10)
          const delay = reconnectDelay(S.reconnectAttempts - 1)
          S.lastError = statusCode
            ? `Conexión cerrada (código ${statusCode}). Reconectando…`
            : 'Conexión cerrada. Reconectando…'
          setTimeout(() => { if (!S.loggedOut && !S.sock) void this.start(key, undefined, { onlyIfLinked: true }).catch(() => {}) }, delay)
        }
      })

      // Guardar mensajes entrantes (delegando el detalle a cada dominio).
      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return
        for (const m of messages) {
          if (m.key.fromMe) continue
          try {
            await this.opts.persistInbound(m, key === 'default' ? null : key.split('::')[0])
          } catch { /* db opcional */ }
        }
      })
    } finally {
      S.starting = false
    }
  }

  /**
   * Watchdog: reconecta las sesiones que quedaron caídas y no fueron cerradas
   * por el usuario (logout). Cubre el caso de que todas las reconexiones con
   * backoff se agotaran o que el backend reiniciara con credenciales ya guardadas.
   * Se llama periódicamente desde el arranque del dominio. Falla en silencio.
   */
  async reconnectDroppedSessions(): Promise<void> {
    if (!this.isEnabled()) return
    for (const [key, S] of this.sessions) {
      if (S.loggedOut) continue
      if (S.status === 'open' || S.status === 'connecting' || S.status === 'qr') continue
      if (S.sock || S.starting) continue
      try { await this.start(key, undefined, { onlyIfLinked: true }) } catch { /* reintenta en el próximo ciclo */ }
    }
  }

  /**
   * Reanuda al arrancar el backend las sesiones que ya tenían credenciales
   * guardadas en Mongo, para que WhatsApp quede activo sin esperar a que el
   * cliente abra Configuración. Falla en silencio.
   */
  async resumeSavedSessions(): Promise<void> {
    if (!this.isEnabled()) return
    try {
      const keys = await listSavedSessionKeys(this.opts.domain, this.opts.authCollection)
      for (const key of keys) {
        try { await this.start(key, undefined, { onlyIfLinked: true }) } catch { /* sigue con las demás */ }
      }
    } catch { /* módulo/colección no disponible */ }
  }

  /** Devuelve el socket abierto o lanza un error claro si no lo está. */
  ensureOpen(companyId?: string, userId?: string): WASocket {
    const S = this.state(companyId, userId)
    if (!S.sock || S.status !== 'open') {
      throw new Error(this.opts.notConnectedMessage)
    }
    return S.sock
  }

  /**
   * Espera a que la conexión esté 'open' hasta `timeoutMs`. Si está reconectando
   * (tiene credenciales), intenta arrancarla. Así un envío disparado justo cuando
   * la sesión está reconectando no falla de inmediato: le da margen a recuperarse.
   */
  async waitForOpen(companyId?: string, userId?: string, timeoutMs = 15_000): Promise<WASocket> {
    const S = this.state(companyId, userId)
    if (S.sock && S.status === 'open') return S.sock
    const t0 = Date.now()
    let lastKick = 0
    while (Date.now() - t0 < timeoutMs) {
      if (S.sock && S.status === 'open') return S.sock
      // Sin socket (caído o recién reiniciado): (re)conectar cada 5 s mientras se espera.
      if (!S.sock && !S.loggedOut && !S.starting && Date.now() - lastKick > 5_000) {
        lastKick = Date.now()
        void this.start(companyId, userId, { onlyIfLinked: true }).catch(() => { /* se reintenta */ })
      }
      await sleep(500)
    }
    return this.ensureOpen(companyId, userId) // lanza el error claro si sigue sin conectar
  }

  /**
   * Envía un mensaje con reintentos automáticos ante fallos temporales de red
   * o saturación del socket. Espera a que la conexión esté abierta (con margen
   * para reconexiones) antes de enviar.
   */
  async sendContent<T>(
    companyId: string | undefined,
    userId: string | undefined,
    to: string,
    content: Record<string, unknown>,
    options: Record<string, unknown> = {},
    retries = 3,
  ): Promise<T> {
    const key = this.key(companyId, userId)
    const S = this.state(companyId, userId)
    const jid = toJid(to)
    S.activeSends = (S.activeSends ?? 0) + 1
    try {
      let lastErr: unknown
      for (let attempt = 0; attempt <= retries; attempt++) {
        // En cada intento se toma el socket ACTUAL: antes se reintentaba sobre
        // el mismo socket ya cerrado y fallaban las 3 veces ("Connection Closed").
        const sock = await this.waitForOpen(companyId, userId, attempt === 0 ? 15_000 : 35_000)
        try {
          const res = await sock.sendMessage(jid, content as any, options as any)
          return res as unknown as T
        } catch (err) {
          lastErr = err
          console.warn(`[whatsapp:${this.opts.channel}] Error al enviar a ${to} (intento ${attempt + 1}/${retries + 1}):`, err instanceof Error ? err.message : err)
          if (attempt === retries) break
          // Conexión caída: se cierra ese socket y se abre otro antes de reintentar.
          if (isConnectionError(err)) this.restartSocket(key, sock)
          await sleep([1500, 4000, 8000][Math.min(attempt, 2)])
        }
      }
      throw lastErr ?? new Error('Fallo al enviar tras reintentos')
    } finally {
      S.activeSends = Math.max(0, (S.activeSends ?? 1) - 1)
      S.lastSendAt = Date.now()
    }
  }

  /**
   * Registro de conexiones y caídas en Mongo (`wa_events`, se borra solo a los
   * 14 días) para poder saber POR QUÉ se desconecta: código de WhatsApp,
   * servidor y hora. Falla en silencio.
   */
  private eventsIndexed = false
  private async logEvent(key: string, type: 'open' | 'close', code?: number, err?: unknown): Promise<void> {
    const reason = code ? Object.entries(DisconnectReason).find(([, v]) => v === code)?.[0] : undefined
    if (type === 'close') console.warn(`[whatsapp:${this.opts.channel}] ${key} cerrada: código ${code ?? '—'} ${reason ?? ''} ${err instanceof Error ? err.message : ''}`.trim())
    try {
      const col = (await getDb(this.opts.domain)).collection('wa_events')
      if (!this.eventsIndexed) {
        this.eventsIndexed = true
        await col.createIndex({ at: 1 }, { expireAfterSeconds: 14 * 24 * 3600 }).catch(() => {})
      }
      await col.insertOne({
        channel: this.opts.channel, key, type, code: code ?? null, reason: reason ?? null,
        message: err instanceof Error ? err.message.slice(0, 300) : null,
        host: this.lease.me.host, at: new Date(),
      })
    } catch { /* opcional */ }
  }

  /** Cierra la sesión y borra las credenciales de una compañía/usuario (fuerza nuevo QR). */
  async clearSession(companyId?: string, userId?: string): Promise<void> {
    const key = this.key(companyId, userId)
    const S = this.state(companyId, userId)
    try { await S.sock?.logout() } catch { /* noop */ }
    S.sock = null
    S.status = 'disconnected'
    S.qrDataUrl = null
    S.pairingCode = null
    S.pairingPhone = null
    S.lastError = null
    S.remoteHolder = null
    S.yieldUntil = 0
    S.linked = false
    S.linkUntil = 0
    await this.lease.release(this.leaseKey(key))
    try {
      const { clear } = await useMongoAuthState(this.opts.domain, this.opts.authCollection, key)
      await clear()
    } catch { /* noop */ }
  }
}
