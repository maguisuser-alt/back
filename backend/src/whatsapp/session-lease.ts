/**
 * Un solo servidor por sesión de WhatsApp.
 *
 * Los dos servicios de Render comparten la base de datos y, por lo tanto, las
 * credenciales de WhatsApp. WhatsApp acepta UNA conexión por vínculo: cuando
 * los dos servidores se conectaban a la vez, cada uno cerraba al otro y los
 * envíos fallaban con "Connection Closed" (fotos que no llegaban).
 *
 * Solución: un "permiso" (lease) por sesión guardado en Mongo. Solo el dueño
 * del permiso conecta y envía; lo renueva cada 20 s y vence a los 60 s si el
 * servidor muere. El servidor principal (ommex-backend.onrender.com) puede
 * pedir el permiso de vuelta: el otro lo suelta cuando no está enviando.
 * Durante un despliegue, la instancia nueva lo pide a la vieja del mismo modo.
 */
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

export interface LeaseIdentity {
  /** Identificador único de este proceso. */
  id: string
  /** Host público del servicio (RENDER_EXTERNAL_URL) o nombre de la máquina. */
  host: string
  /** true en el servidor principal. */
  preferred: boolean
  /** Momento de arranque del proceso (ms). */
  startedAt: number
}

export interface LeaseDoc {
  key: string
  owner: string
  host: string
  preferred: boolean
  startedAt: number
  expiresAt: number
  /** Estado de la conexión en el dueño ('open' = listo para enviar). */
  connStatus?: string
  /** Otro proceso pidió el permiso (lo suelta el dueño cuando no esté enviando). */
  wanted?: string
}

export const LEASE_TTL_MS = 60_000
export const LEASE_RENEW_MS = 20_000

/** ¿`me` debe quedarse con el permiso que tiene `cur`? (principal > secundario; mismo servicio: el más nuevo). */
export function outranks(me: LeaseIdentity, cur: Pick<LeaseDoc, 'preferred' | 'host' | 'startedAt'>): boolean {
  if (me.preferred && !cur.preferred) return true
  if (me.preferred === cur.preferred && me.host === cur.host && me.startedAt > cur.startedAt) return true
  return false
}

export type AcquireDecision = 'insert' | 'take' | 'request-handoff' | 'held'

export function decideAcquire(cur: LeaseDoc | null, me: LeaseIdentity, now: number): AcquireDecision {
  if (!cur) return 'insert'
  if (cur.owner === me.id || cur.expiresAt <= now) return 'take'
  return outranks(me, cur) ? 'request-handoff' : 'held'
}

export type RenewDecision = 'extend' | 'yield' | 'lost' | 'reacquire'

export function decideRenew(cur: LeaseDoc | null, me: LeaseIdentity, now: number): RenewDecision {
  if (!cur) return 'reacquire'
  if (cur.owner !== me.id) return cur.expiresAt <= now ? 'reacquire' : 'lost'
  if (cur.wanted && cur.wanted !== me.id) return 'yield'
  return 'extend'
}

/** Acceso a la colección de permisos (Mongo en producción, memoria en pruebas). */
export interface LeaseStore {
  find(key: string): Promise<LeaseDoc | null>
  insert(doc: LeaseDoc): Promise<boolean>
  /** Reemplaza solo si sigue igual (dueño y vencimiento) que `expect`. */
  replaceIf(expect: Pick<LeaseDoc, 'key' | 'owner' | 'expiresAt'>, doc: LeaseDoc): Promise<boolean>
  setWanted(key: string, owner: string, wanted: string): Promise<void>
  extend(key: string, owner: string, expiresAt: number, connStatus?: string): Promise<boolean>
  remove(key: string, owner: string): Promise<void>
}

export function defaultIdentity(env: NodeJS.ProcessEnv = process.env): LeaseIdentity {
  let host = hostname()
  try { if (env.RENDER_EXTERNAL_URL) host = new URL(env.RENDER_EXTERNAL_URL).host } catch { /* nombre de máquina */ }
  const primary = (env.WHATSAPP_PRIMARY_HOST || 'ommex-backend.onrender.com').toLowerCase()
  return {
    id: `${host}#${process.pid}#${randomBytes(4).toString('hex')}`,
    host,
    preferred: host.toLowerCase() === primary,
    startedAt: Date.now(),
  }
}

export interface AcquireResult {
  ok: boolean
  /** Quién lo tiene (si no se obtuvo). */
  holder?: LeaseDoc
  /** Se pidió el permiso al dueño actual. */
  handoffRequested?: boolean
  /** No se pudo consultar la base de permisos (se reintenta más tarde). */
  unavailable?: boolean
}

/**
 * Cliente de permisos. Si la base falla al pedir el permiso NO se conecta
 * (se reintenta); si falla al renovarlo, se conserva la conexión actual.
 */
export function createLeaseClient(store: LeaseStore, me: LeaseIdentity, now: () => number = Date.now) {
  const docFor = (key: string): LeaseDoc => ({
    key, owner: me.id, host: me.host, preferred: me.preferred, startedAt: me.startedAt, expiresAt: now() + LEASE_TTL_MS, connStatus: 'connecting',
  })
  const acquire = async (key: string): Promise<AcquireResult> => {
    try {
      const cur = await store.find(key)
      const d = decideAcquire(cur, me, now())
      if (d === 'insert') return { ok: await store.insert(docFor(key)) }
      if (d === 'take') return { ok: await store.replaceIf({ key, owner: cur!.owner, expiresAt: cur!.expiresAt }, docFor(key)) }
      if (d === 'request-handoff') {
        if (cur!.wanted !== me.id) await store.setWanted(key, cur!.owner, me.id)
        return { ok: false, holder: cur!, handoffRequested: true }
      }
      return { ok: false, holder: cur! }
    } catch {
      // Sin poder comprobar quién tiene la sesión NO se conecta: si el otro
      // servidor la tiene abierta, conectarse a la vez cierra las dos y puede
      // hacer que WhatsApp desvincule el dispositivo. El watchdog reintenta.
      return { ok: false, unavailable: true }
    }
  }
  return {
    me,
    acquire,
    async renew(key: string, busy: boolean, connStatus?: string): Promise<'ok' | 'yield' | 'lost'> {
      try {
        const cur = await store.find(key)
        const d = decideRenew(cur, me, now())
        if (d === 'lost') return 'lost'
        if (d === 'reacquire') {
          if (!(await acquire(key)).ok) return 'lost'
          await store.extend(key, me.id, now() + LEASE_TTL_MS, connStatus)
          return 'ok'
        }
        // Se pidió el permiso: se suelta solo cuando no hay envíos en curso.
        if (d === 'yield' && !busy) return 'yield'
        return (await store.extend(key, me.id, now() + LEASE_TTL_MS, connStatus)) ? 'ok' : 'lost'
      } catch {
        return 'ok'
      }
    },
    async release(key: string): Promise<void> {
      try { await store.remove(key, me.id) } catch { /* vence solo */ }
    },
    /** Dueño vigente que no es este proceso (null = libre o mío). */
    async heldElsewhere(key: string): Promise<LeaseDoc | null> {
      try {
        const cur = await store.find(key)
        if (!cur || cur.owner === me.id || cur.expiresAt <= now()) return null
        return cur
      } catch {
        return null
      }
    },
  }
}

export type LeaseClient = ReturnType<typeof createLeaseClient>

/** Implementación en memoria (pruebas). */
export function memoryLeaseStore(): LeaseStore & { docs: Map<string, LeaseDoc> } {
  const docs = new Map<string, LeaseDoc>()
  return {
    docs,
    async find(key) { const d = docs.get(key); return d ? { ...d } : null },
    async insert(doc) { if (docs.has(doc.key)) return false; docs.set(doc.key, { ...doc }); return true },
    async replaceIf(expect, doc) {
      const d = docs.get(expect.key)
      if (!d || d.owner !== expect.owner || d.expiresAt !== expect.expiresAt) return false
      docs.set(doc.key, { ...doc }); return true
    },
    async setWanted(key, owner, wanted) { const d = docs.get(key); if (d && d.owner === owner) d.wanted = wanted },
    async extend(key, owner, expiresAt, connStatus) {
      const d = docs.get(key)
      if (!d || d.owner !== owner) return false
      d.expiresAt = expiresAt
      if (connStatus) d.connStatus = connStatus
      return true
    },
    async remove(key, owner) { const d = docs.get(key); if (d && d.owner === owner) docs.delete(key) },
  }
}

type MinimalCollection = {
  findOne(filter: object, opts?: object): Promise<unknown>
  insertOne(doc: object): Promise<unknown>
  updateOne(filter: object, update: object): Promise<{ modifiedCount?: number; matchedCount?: number }>
  deleteOne(filter: object): Promise<unknown>
  createIndex(spec: object, opts?: object): Promise<unknown>
}

/** Implementación en Mongo (colección `wa_session_leases`, índice único por `key`). */
export function mongoLeaseStore(getCol: () => Promise<MinimalCollection>): LeaseStore {
  let indexed = false
  const col = async () => {
    const c = await getCol()
    if (!indexed) { indexed = true; void c.createIndex({ key: 1 }, { unique: true }).catch(() => { indexed = false }) }
    return c
  }
  return {
    async find(key) { return ((await (await col()).findOne({ key }, { projection: { _id: 0 } })) as LeaseDoc | null) ?? null },
    async insert(doc) {
      try { await (await col()).insertOne({ ...doc }); return true } catch { return false }
    },
    async replaceIf(expect, doc) {
      const r = await (await col()).updateOne(
        { key: expect.key, owner: expect.owner, expiresAt: expect.expiresAt },
        { $set: { ...doc }, $unset: { wanted: '' } },
      )
      return (r.modifiedCount ?? 0) === 1
    },
    async setWanted(key, owner, wanted) { await (await col()).updateOne({ key, owner }, { $set: { wanted } }) },
    async extend(key, owner, expiresAt, connStatus) {
      const r = await (await col()).updateOne({ key, owner }, { $set: { expiresAt, ...(connStatus ? { connStatus } : {}) } })
      return (r.matchedCount ?? 0) === 1
    },
    async remove(key, owner) { await (await col()).deleteOne({ key, owner }) },
  }
}
