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
  if ((env.WHATSAPP_ROLE || '').trim().toLowerCase() !== 'relay') return false
  let target: string
  try { target = new URL(primaryBaseUrl(env)).host.toLowerCase() } catch { return false }
  return ownHost(env) !== target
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
