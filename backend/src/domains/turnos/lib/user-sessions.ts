/**
 * Sesiones por dispositivo y límite de accesos simultáneos (lo fija el root).
 *
 * Cada inicio de sesión crea un registro en `user_sessions` y su id (`sid`)
 * viaja en el JWT. Si el usuario tiene límite (p. ej. 1 = un solo dispositivo)
 * y ya tiene esa cantidad abierta, se cierran las MÁS ANTIGUAS: el dispositivo
 * anterior se cierra solo en su siguiente consulta (≈10 s) con el aviso
 * "Se inició sesión en otro dispositivo".
 *
 * Límite: el del usuario (`maxSessions`) si está definido; si no, el de la
 * empresa (`maxSessionsPerUser`); 0 o ausente = sin límite.
 * Tokens viejos (sin `sid`) siguen sirviendo solo si el usuario NO tiene límite.
 */
import { randomBytes } from 'node:crypto'
import { getDb } from '../../../core/mongo.js'

export const MAX_SESSIONS_LIMIT = 20

export interface UserSessionDoc {
  sid: string
  userId: string
  companyId: string
  device: string
  createdAt: string
  lastSeenAt: string
}

/** Límite efectivo: usuario → empresa → sin límite (0). */
export function resolveSessionLimit(userLimit: unknown, companyLimit: unknown): number {
  const norm = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_SESSIONS_LIMIT) : null
  }
  return norm(userLimit) ?? norm(companyLimit) ?? 0
}

/** Valida el valor que manda el root: entero 0..20 (o null para "usar el de la empresa" si se permite). */
export function parseSessionLimit(value: unknown, allowNull: boolean): { ok: true; value: number | null } | { ok: false } {
  if (value === null || value === '') return allowNull ? { ok: true, value: null } : { ok: false }
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 0 || n > MAX_SESSIONS_LIMIT) return { ok: false }
  return { ok: true, value: n }
}

/**
 * Sesiones a cerrar al abrir una nueva: con límite N se conservan las N-1 más
 * recientes (más la nueva). Devuelve los sid a cerrar.
 */
export function sessionsToClose(existing: Array<Pick<UserSessionDoc, 'sid' | 'createdAt'>>, limit: number): string[] {
  if (limit <= 0) return []
  const keep = Math.max(limit - 1, 0)
  return [...existing]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(keep)
    .map((s) => s.sid)
}

/** Nombre corto del dispositivo a partir del User-Agent (solo para mostrarlo al root). */
export function deviceLabel(ua: string | undefined): string {
  const u = ua ?? ''
  const os = /Android/i.test(u) ? 'Android' : /iPhone|iPad|iOS/i.test(u) ? 'iPhone/iPad' : /Windows/i.test(u) ? 'Windows' : /Mac OS X|Macintosh/i.test(u) ? 'Mac' : /Linux/i.test(u) ? 'Linux' : 'Otro'
  const br = /Edg\//.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Navegador'
  return `${br} · ${os}`
}

async function col() {
  const db = await getDb('turnos')
  return db.collection<UserSessionDoc>('user_sessions')
}

let indexesReady = false
async function ensureIndexes(): Promise<void> {
  if (indexesReady) return
  indexesReady = true
  const c = await col()
  await Promise.all([
    c.createIndex({ sid: 1 }, { unique: true }),
    c.createIndex({ userId: 1, createdAt: -1 }),
    // Sesiones sin uso por 30 días se borran solas.
    c.createIndex({ lastSeenAtDate: 1 }, { expireAfterSeconds: 30 * 24 * 3600 }),
  ]).catch(() => { indexesReady = false })
}

// Caché corta de "sesión viva" (igual que access-cache): se invalida al cerrar.
const TTL_MS = 10_000
const aliveCache = new Map<string, { alive: boolean; at: number }>()

/** Abre una sesión y cierra las que sobren según el límite. */
export async function openSession(input: { userId: string; companyId: string; ua?: string; limit: number }): Promise<{ sid: string; closed: number }> {
  await ensureIndexes()
  const c = await col()
  const existing = await c.find({ userId: input.userId } as never, { projection: { _id: 0, sid: 1, createdAt: 1 } }).toArray()
  const close = sessionsToClose(existing, input.limit)
  if (close.length) {
    await c.deleteMany({ sid: { $in: close } } as never)
    for (const sid of close) aliveCache.set(sid, { alive: false, at: Date.now() })
  }
  const now = new Date()
  const sid = randomBytes(12).toString('base64url')
  await c.insertOne({
    sid, userId: input.userId, companyId: input.companyId, device: deviceLabel(input.ua),
    createdAt: now.toISOString(), lastSeenAt: now.toISOString(), lastSeenAtDate: now,
  } as never)
  aliveCache.set(sid, { alive: true, at: Date.now() })
  return { sid, closed: close.length }
}

/** true si la sesión sigue abierta (caché de 10 s). */
export async function isSessionAlive(sid: string): Promise<boolean> {
  const hit = aliveCache.get(sid)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.alive
  const c = await col()
  const alive = (await c.countDocuments({ sid } as never, { limit: 1 })) > 0
  aliveCache.set(sid, { alive, at: Date.now() })
  if (aliveCache.size > 5000) aliveCache.clear()
  return alive
}

/** Marca actividad (como mucho una vez por minuto por sesión). */
const touched = new Map<string, number>()
export function touchSession(sid: string): void {
  const last = touched.get(sid) ?? 0
  if (Date.now() - last < 60_000) return
  touched.set(sid, Date.now())
  if (touched.size > 5000) touched.clear()
  const now = new Date()
  void col().then((c) => c.updateOne({ sid } as never, { $set: { lastSeenAt: now.toISOString(), lastSeenAtDate: now } } as never)).catch(() => {})
}

export async function closeSession(sid: string): Promise<void> {
  const c = await col()
  await c.deleteOne({ sid } as never)
  aliveCache.set(sid, { alive: false, at: Date.now() })
}

/** Cierra todas las sesiones de un usuario (o todas menos `keep`). Devuelve cuántas cerró. */
export async function closeUserSessions(userId: string, keep?: string): Promise<number> {
  const c = await col()
  const list = await c.find({ userId } as never, { projection: { _id: 0, sid: 1 } }).toArray()
  const close = list.map((s) => s.sid).filter((sid) => sid !== keep)
  if (!close.length) return 0
  await c.deleteMany({ sid: { $in: close } } as never)
  for (const sid of close) aliveCache.set(sid, { alive: false, at: Date.now() })
  return close.length
}

/** Aplica un límite nuevo a las sesiones ya abiertas (cierra las más antiguas que sobren). */
export async function enforceLimit(userId: string, limit: number): Promise<number> {
  if (limit <= 0) return 0
  const c = await col()
  const list = await c.find({ userId } as never, { projection: { _id: 0, sid: 1, createdAt: 1 } }).toArray()
  // Con límite N se conservan las N más recientes (aquí no se abre ninguna nueva).
  const close = sessionsToClose(list, limit + 1)
  if (!close.length) return 0
  await c.deleteMany({ sid: { $in: close } } as never)
  for (const sid of close) aliveCache.set(sid, { alive: false, at: Date.now() })
  return close.length
}

/** Sesiones abiertas por usuario (para el panel root). */
export async function listSessionsByUser(userIds: string[]): Promise<Map<string, Array<Pick<UserSessionDoc, 'sid' | 'device' | 'createdAt' | 'lastSeenAt'>>>> {
  const out = new Map<string, Array<Pick<UserSessionDoc, 'sid' | 'device' | 'createdAt' | 'lastSeenAt'>>>()
  if (!userIds.length) return out
  const c = await col()
  const rows = await c.find({ userId: { $in: userIds } } as never, { projection: { _id: 0, sid: 1, userId: 1, device: 1, createdAt: 1, lastSeenAt: 1 } })
    .sort({ createdAt: -1 }).toArray()
  for (const r of rows) {
    const list = out.get(r.userId) ?? []
    list.push({ sid: r.sid, device: r.device, createdAt: r.createdAt, lastSeenAt: r.lastSeenAt })
    out.set(r.userId, list)
  }
  return out
}
