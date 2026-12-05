/**
 * Protección SSRF para URLs que el servidor descarga (adjuntos del correo, QA-08).
 *
 * - Solo https (http únicamente fuera de producción).
 * - Se rechazan localhost, nombres internos e IPs privadas, loopback y link-local
 *   (incluida la de metadatos de la nube 169.254.169.254), tanto si vienen
 *   escritas en la URL como si el DNS las resuelve así.
 * - Las redirecciones se siguen a mano (máx. 3) validando cada salto.
 */
import { lookup } from 'node:dns/promises'
import net from 'node:net'

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 10 || a === 127 || a === 0
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
      || a >= 224
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase()
    if (v === '::1' || v === '::') return true
    if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateIp(mapped[1])
    return false
  }
  return true
}

/** Validación sin red: esquema y host. */
export function isAllowedRemoteUrl(raw: string): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  const allowHttp = process.env.NODE_ENV !== 'production'
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return false
  if (u.username || u.password) return false
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return false
  if (net.isIP(host)) return !isPrivateIp(host)
  return true
}

async function resolvesToPublic(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host)) return !isPrivateIp(host)
  try {
    const addrs = await lookup(host, { all: true })
    return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address))
  } catch {
    return false
  }
}

/**
 * fetch con validación SSRF en cada salto. Devuelve null si la URL (o una
 * redirección) no está permitida.
 */
export async function safeFetch(raw: string, init: RequestInit = {}, maxRedirects = 3): Promise<Response | null> {
  let current = raw
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedRemoteUrl(current)) return null
    if (!(await resolvesToPublic(new URL(current).hostname))) return null
    const res = await fetch(current, { ...init, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(20_000) })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return res
      current = new URL(location, current).toString()
      continue
    }
    return res
  }
  return null
}
