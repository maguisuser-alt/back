/**
 * Almacén Mongo de la auditoría y del límite por hora de POST /whatsapp-web/send-file.
 * Colección `whatsapp_file_audit` (compartida por los dos servidores, así el límite es único).
 * Índices (se crean solos al primer uso): { companyId, userId, at: -1 } y TTL sobre `at` (180 días).
 */
import { ObjectId, type Db } from 'mongodb'
import type { SendAuditStore } from './send-file.js'

export const FILE_AUDIT_COLLECTION = 'whatsapp_file_audit'
export const FILE_AUDIT_TTL_SECONDS = 180 * 24 * 3600

const indexed = new WeakMap<Db, Promise<void>>()

/** Crea los índices una sola vez por conexión; las llamadas simultáneas esperan a la misma promesa. */
function ensureIndexes(db: Db): Promise<void> {
  const known = indexed.get(db)
  if (known) return known
  const col = db.collection(FILE_AUDIT_COLLECTION)
  const p = (async () => {
    try {
      await col.createIndex({ companyId: 1, userId: 1, at: -1 })
      await col.createIndex({ at: 1 }, { expireAfterSeconds: FILE_AUDIT_TTL_SECONDS })
    } catch (err) {
      indexed.delete(db)
      console.warn('[whatsapp-web] No se pudieron crear los índices de auditoría de archivos:', err instanceof Error ? err.message : err)
    }
  })()
  indexed.set(db, p)
  return p
}

export function createMongoSendAuditStore(getDb: () => Db | Promise<Db>): SendAuditStore {
  return {
    async reserve(entry, windowStart) {
      const db = await getDb()
      await ensureIndexes(db)
      const col = db.collection(FILE_AUDIT_COLLECTION)
      const ins = await col.insertOne({ ...entry })
      const filter = { companyId: entry.companyId, userId: entry.userId, status: { $in: ['pending', 'sent'] }, at: { $gte: windowStart } }
      const [count, oldest] = await Promise.all([
        col.countDocuments(filter),
        col.find(filter, { projection: { at: 1 } }).sort({ at: 1 }).limit(1).toArray(),
      ])
      return { id: String(ins.insertedId), count, oldestAt: (oldest[0]?.at as Date | undefined) ?? null }
    },
    async finish(id, patch) {
      const db = await getDb()
      await db.collection(FILE_AUDIT_COLLECTION).updateOne({ _id: new ObjectId(id) }, { $set: { ...patch } })
    },
  }
}
