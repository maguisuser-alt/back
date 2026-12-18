/**
 * Servidor preferido (lo elige el root en el panel).
 *
 * Los frontends tienen dos backends: principal (ommex-backend) y respaldo
 * (ommex-backend-2ea0). Antes siempre preferían el principal y pasaban al
 * respaldo solo si fallaba. Ahora el root decide cuál se usa primero; el otro
 * sigue de reserva automática si el elegido no responde.
 *
 * Se guarda en Mongo (compartido por los dos servidores) y se publica en
 * `GET /health` como `routing: { preferred }`, que los frontends ya consultan.
 * WhatsApp no cambia: sigue con su propio relevo (whatsapp/relay.ts).
 */
import { getDb } from './mongo.js'

export type PreferredServer = 'primary' | 'fallback'

export interface ServerRouting {
  preferred: PreferredServer
  updatedAt: string | null
  updatedBy: string | null
}

const COLLECTION = 'platform_settings'
const DOC_ID = 'server-routing'
const CACHE_MS = 30_000

const DEFAULT_ROUTING: ServerRouting = { preferred: 'primary', updatedAt: null, updatedBy: null }

/** Valida el valor recibido; null si no es válido. */
export function parsePreferred(value: unknown): PreferredServer | null {
  return value === 'primary' || value === 'fallback' ? value : null
}

let cache: { value: ServerRouting; at: number } | null = null
let loading: Promise<ServerRouting> | null = null

async function load(): Promise<ServerRouting> {
  const db = await getDb('turnos')
  const doc = await db.collection(COLLECTION).findOne({ _id: DOC_ID as never })
  const value: ServerRouting = {
    preferred: parsePreferred(doc?.preferred) ?? 'primary',
    updatedAt: typeof doc?.updatedAt === 'string' ? doc.updatedAt : null,
    updatedBy: typeof doc?.updatedBy === 'string' ? doc.updatedBy : null,
  }
  cache = { value, at: Date.now() }
  return value
}

/** Lee la preferencia (caché de 30 s). Si Mongo falla, conserva el último valor conocido. */
export async function getServerRouting(): Promise<ServerRouting> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value
  loading ??= load().catch(() => cache?.value ?? DEFAULT_ROUTING).finally(() => { loading = null })
  return loading
}

/** Valor para /health: nunca espera a Mongo (refresca en segundo plano). */
export function cachedServerRouting(): ServerRouting {
  if (!cache || Date.now() - cache.at >= CACHE_MS) void getServerRouting()
  return cache?.value ?? DEFAULT_ROUTING
}

export async function setServerRouting(preferred: PreferredServer, updatedBy: string): Promise<ServerRouting> {
  const db = await getDb('turnos')
  const updatedAt = new Date().toISOString()
  await db.collection(COLLECTION).updateOne(
    { _id: DOC_ID as never },
    { $set: { preferred, updatedAt, updatedBy } },
    { upsert: true },
  )
  const value: ServerRouting = { preferred, updatedAt, updatedBy }
  cache = { value, at: Date.now() }
  return value
}

/** Solo pruebas. */
export function __setRoutingCacheForTests(value: ServerRouting | null): void {
  cache = value ? { value, at: Date.now() } : null
}
