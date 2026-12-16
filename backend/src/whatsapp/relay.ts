/**
 * WhatsApp en UN solo servidor.
 *
 * El backend está desplegado en dos servicios de Render (principal y respaldo)
 * que comparten la base de datos y, por tanto, las credenciales de WhatsApp.
 * WhatsApp admite UNA conexión por dispositivo vinculado: cuando la sesión
 * pasaba de un servidor al otro (el principal se dormía en el plan gratuito,
 * un despliegue reiniciaba los dos, los frontends saltaban al respaldo…) había
 * una desconexión en cada cambio, y si los dos llegaban a conectarse a la vez
 * WhatsApp podía dar el dispositivo por inválido.
 *
 * Con `WHATSAPP_ROLE=relay` (solo en el servidor de RESPALDO) ese servidor no
 * abre nunca WhatsApp: reenvía cada petición de WhatsApp al principal
 * (`WHATSAPP_PRIMARY_URL`, por defecto https://<WHATSAPP_PRIMARY_HOST>). La
 * petición también despierta al principal si estaba dormido.
 *
 * Con `WHATSAPP_ROLE=auto` (conmutación automática, recomendado en el
 * RESPALDO) el servidor vigila `/health` del principal: mientras responde,
 * reenvía como `relay`; si deja de responder (suspendido, caído) durante
 * FAILOVER_DOWN_AFTER comprobaciones seguidas, atiende WhatsApp él mismo con
 * las credenciales compartidas de Mongo; cuando el principal vuelve, regresa
 * a reenviar y el principal recupera la sesión con el permiso de
 * session-lease.ts. No hay que tocar variables al pasar de un servidor a otro.
 *
 * Sin la variable, el comportamiento es el de siempre (los dos pueden conectar
 * y se reparten la sesión con el permiso de session-lease.ts).
 */
import type { NextFunction, Request, Response } from 'express'

/** Cabecera que marca una petición ya reenviada (evita bucles). */
export const RELAYED_HEADER = 'x-ommex-wa-relayed'

const DEFAULT_PRIMARY_HOST = 'ommex-backend.onrender.com'

export function primaryHost(env: NodeJS.ProcessEnv = process.env): string {
  return (env.WHATSAPP_PRIMARY_HOST || DEFAULT_PRIMARY_HOST).toLowerCase()
}

export function primaryBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.WHATSAPP_PRIMARY_URL || '').trim().replace(/\/+$/, '')
  return explicit || `https://${primaryHost(env)}`
}

/** Host público de ESTE servicio (Render lo inyecta en RENDER_EXTERNAL_URL). */
function ownHost(env: NodeJS.ProcessEnv): string | null {
  try { return env.RENDER_EXTERNAL_URL ? new URL(env.RENDER_EXTERNAL_URL).host.toLowerCase() : null } catch { return null }
}

/**
 * true si este servidor solo reenvía WhatsApp al principal. Nunca en el propio
 * principal (aunque tenga la variable por error), para no dejar WhatsApp sin
 * ningún servidor que lo atienda.
 */
export function isWhatsAppRelay(env: NodeJS.ProcessEnv = process.env): boolean {
  const role = whatsAppRole(env)
  if (role === 'local') return false
  let target: string
  try { target = new URL(primaryBaseUrl(env)).host.toLowerCase() } catch { return false }
  if (ownHost(env) === target) return false
  return role === 'relay' || failover.primaryUp
}

export type WhatsAppRole = 'relay' | 'auto' | 'local'

/** Rol configurado: relay (siempre reenvía), auto (según la salud del principal) o local. */
export function whatsAppRole(env: NodeJS.ProcessEnv = process.env): WhatsAppRole {
  const v = (env.WHATSAPP_ROLE || '').trim().toLowerCase()
  return v === 'relay' ? 'relay' : v === 'auto' || v === 'failover' ? 'auto' : 'local'
}

// ── Conmutación automática (WHATSAPP_ROLE=auto) ──

/** Comprobaciones fallidas seguidas para dar el principal por caído. */
export const FAILOVER_DOWN_AFTER = 3
/** Comprobaciones correctas seguidas para devolverle WhatsApp al principal. */
export const FAILOVER_UP_AFTER = 2
const FAILOVER_INTERVAL_MS = 20_000
/** Holgado: un principal dormido en Render tarda ~1 min en responder. */
const FAILOVER_TIMEOUT_MS = 75_000

const failover = {
  primaryUp: true,
  fails: 0,
  oks: 0,
  lastCheckAt: 0,
  lastChangeAt: 0,
  started: false,
  listeners: [] as Array<(relay: boolean) => void>,
}

/** Avisa cuando este servidor pasa de reenviar a atender WhatsApp (o al revés). */
export function onWhatsAppRelayChange(fn: (relay: boolean) => void): void {
  failover.listeners.push(fn)
}

function setPrimaryUp(up: boolean): void {
  if (failover.primaryUp === up) return
  failover.primaryUp = up
  failover.lastChangeAt = Date.now()
  console.warn(up
    ? `[whatsapp:failover] El principal (${primaryBaseUrl()}) volvió: WhatsApp regresa a él.`
    : `[whatsapp:failover] El principal (${primaryBaseUrl()}) no responde: este servidor atiende WhatsApp.`)
  const relay = up // en modo auto (único que vigila) reenviar = principal vivo
  for (const fn of failover.listeners) {
    try { fn(relay) } catch { /* un oyente no frena a los demás */ }
  }
}

/** Registra el resultado de una comprobación de salud del principal. */
export function recordPrimaryHealth(ok: boolean): void {
  failover.lastCheckAt = Date.now()
  if (ok) {
    failover.fails = 0
    failover.oks += 1
    if (!failover.primaryUp && failover.oks >= FAILOVER_UP_AFTER) setPrimaryUp(true)
  } else {
    failover.oks = 0
    failover.fails += 1
    if (failover.primaryUp && failover.fails >= FAILOVER_DOWN_AFTER) setPrimaryUp(false)
  }
}

/** Una comprobación: el principal está vivo si /health responde 200 con status "ok". */
export async function checkPrimaryHealth(fetchImpl: typeof fetch = fetch, timeoutMs = FAILOVER_TIMEOUT_MS): Promise<boolean> {
  try {
    const r = await fetchImpl(`${primaryBaseUrl()}/health`, {
      headers: { [RELAYED_HEADER]: '1', accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r.ok) return false
    const body = await r.json().catch(() => null) as { status?: string } | null
    return body?.status === 'ok'
  } catch {
    return false
  }
}

/** Arranca la vigilancia del principal (solo con WHATSAPP_ROLE=auto en el respaldo). Idempotente. */
export function startWhatsAppFailoverMonitor(env: NodeJS.ProcessEnv = process.env): void {
  if (failover.started || whatsAppRole(env) !== 'auto') return
  let target: string
  try { target = new URL(primaryBaseUrl(env)).host.toLowerCase() } catch { return }
  if (ownHost(env) === target) return // el propio principal no se vigila
  failover.started = true
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { recordPrimaryHealth(await checkPrimaryHealth()) } finally { running = false }
  }
  void tick()
  setInterval(() => { void tick() }, FAILOVER_INTERVAL_MS).unref?.()
  console.log(`[whatsapp:failover] Conmutación automática activa: vigilando ${primaryBaseUrl()}/health.`)
}

/** Estado público (sin secretos) para /health. */
export function whatsAppFailoverStatus(env: NodeJS.ProcessEnv = process.env) {
  return {
    role: whatsAppRole(env),
    mode: isWhatsAppRelay(env) ? 'relay' as const : 'local' as const,
    ...(whatsAppRole(env) === 'auto'
      ? {
          primaryUp: failover.primaryUp,
          lastCheckAt: failover.lastCheckAt ? new Date(failover.lastCheckAt).toISOString() : null,
          lastChangeAt: failover.lastChangeAt ? new Date(failover.lastChangeAt).toISOString() : null,
        }
      : {}),
  }
}

/** Solo pruebas: reinicia el estado de la conmutación. */
export function __resetFailoverForTests(): void {
  failover.primaryUp = true
  failover.fails = 0
  failover.oks = 0
  failover.lastCheckAt = 0
  failover.lastChangeAt = 0
  failover.listeners = []
}

/** Cabeceras que se pasan al principal (autenticación y tipo de contenido). */
const FORWARD_HEADERS = ['authorization', 'content-type', 'accept', 'x-ommex-internal', 'x-company-id', 'x-user-id']

/**
 * Middleware que reenvía la petición a `${primary}${prefix}${req.url}` y
 * devuelve la respuesta tal cual (JSON o imagen del QR). El principal vuelve a
 * comprobar la autenticación. Si tarda (se está despertando) responde 503 con
 * un mensaje claro; los frontends ya reintentan.
 */
export function proxyWhatsAppToPrimary(prefix: string, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
  const timeoutMs = opts.timeoutMs ?? 100_000 // arranque en frío de Render ≈ 1 min
  const doFetch = opts.fetchImpl ?? fetch
  return async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    if (req.headers[RELAYED_HEADER]) {
      res.status(508).json({ message: 'Bucle de reenvío de WhatsApp: revisa WHATSAPP_ROLE y WHATSAPP_PRIMARY_URL.' })
      return
    }
    const url = `${primaryBaseUrl()}${prefix}${req.url}`
    const headers: Record<string, string> = { [RELAYED_HEADER]: '1' }
    for (const h of FORWARD_HEADERS) {
      const v = req.headers[h]
      if (typeof v === 'string' && v) headers[h] = v
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined
    if (hasBody) headers['content-type'] = 'application/json'
    try {
      const r = await doFetch(url, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const type = r.headers.get('content-type')
      if (type) res.setHeader('Content-Type', type)
      res.status(r.status).send(Buffer.from(await r.arrayBuffer()))
    } catch (err) {
      console.warn(`[whatsapp:relay] No se pudo reenviar ${req.method} ${prefix}${req.path} al principal:`, err instanceof Error ? err.message : err)
      res.status(503).json({ message: 'El servidor de WhatsApp se está iniciando. Reintenta en un minuto.', code: 'WA_PRIMARY_UNAVAILABLE' })
    }
  }
}

/**
 * Monta WhatsApp decidiendo en CADA petición: reenvía al principal mientras
 * este servidor está en modo reenvío y usa el router local cuando no (así la
 * conmutación automática no necesita reiniciar el servidor).
 */
export function whatsAppRoute(localRouter: (req: Request, res: Response, next: NextFunction) => unknown, prefix: string) {
  const proxy = proxyWhatsAppToPrimary(prefix)
  return (req: Request, res: Response, next: NextFunction) => {
    if (isWhatsAppRelay()) return proxy(req, res, next)
    return localRouter(req, res, next)
  }
}
