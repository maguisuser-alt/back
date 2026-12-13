/**
 * Implementación de Mongo del almacén de solicitudes (ver turn-requests-repo.ts).
 *
 * Los parches se aplican con un PIPELINE de actualización: así `$ifNull` cubre los
 * campos que el cliente haya guardado como null y todo valor va dentro de
 * `$literal` (un texto que empiece por "$" no se interpreta como campo).
 * Índices: ver ensureTurnosIndexes() en mongodb.ts.
 */
import type { Document } from 'mongodb'
import type { Turn } from '../types.js'
import { getDb, getTurnsCollection } from './mongodb.js'
import { MAX_EVENTS, type BoardQuery, type JobKind, type CasFilter, type RequestPatch, type TokenDoc, type TurnRequestRepo } from './turn-requests-repo.js'

const TOKENS = 'turnRequestTokens'
const NO_ID = { projection: { _id: 0 } } as const

export function buildMongoFilter(f: CasFilter): Document {
  const q: Document = {}
  if (f.turnId !== undefined) q.id = f.turnId
  if (f.companyId !== undefined) q.companyId = f.companyId
  if (f.requestId !== undefined) q['request.id'] = f.requestId
  if (f.prevRequestId === null) q['request.id'] = null // sin solicitud (campo ausente o null)
  else if (typeof f.prevRequestId === 'string') q['request.id'] = f.prevRequestId
  if (f.requestStatusIn) q['request.status'] = { $in: f.requestStatusIn }
  if (f.estadoIn) q.estado = { $in: f.estadoIn }
  if (f.noCheckIn) q['attendance.checkIn'] = null
  if (f.expiredBefore !== undefined) q['request.expiresAt'] = { $lte: f.expiredBefore }
  const and: Document[] = []
  if (f.channelClaimable) {
    const { name, nowIso, staleIso } = f.channelClaimable
    const base = `request.channels.${name}`
    and.push({ $or: [
      { [`${base}.status`]: 'pendiente', [`${base}.nextAttemptAt`]: { $lte: nowIso } },
      { [`${base}.status`]: 'enviando', [`${base}.claimedAt`]: { $lte: staleIso } },
    ] })
  }
  if (f.channelStatusIs) q[`request.channels.${f.channelStatusIs.name}.status`] = f.channelStatusIs.status
  if (f.noticeClaimable) {
    and.push({ $or: [
      { 'request.supervisorNotice.status': 'pendiente' },
      { 'request.supervisorNotice.status': 'enviando', 'request.supervisorNotice.claimedAt': { $lte: f.noticeClaimable.staleIso } },
    ] })
  }
  if (f.reminderDue) {
    q['request.reminderAt'] = { $lte: f.reminderDue.nowIso }
    q['request.reminderSentAt'] = null // ausente o null
  }
  if (and.length) q.$and = and
  return q
}

/** Quita claves con valor undefined (el cliente de Mongo las guardaría como null). Conserva Date y demás. */
export function stripUndefined<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => stripUndefined(x)) as unknown as T
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = stripUndefined(x)
    return out as T
  }
  return v
}

export function buildMongoPipeline(patch: RequestPatch): Document[] {
  const setStage: Document = {}
  const unsetKeys = [...(patch.unset ?? [])]
  for (const [k, v] of Object.entries(patch.set ?? {})) {
    // Un valor undefined equivale a quitar el campo (en memoria se descarta; en Mongo sería null).
    if (v === undefined) unsetKeys.push(k)
    else setStage[k] = { $literal: stripUndefined(v) }
  }
  const fullRequest = (patch.set ?? {}).request as { events?: unknown[] } | undefined
  if (patch.pushEvent && fullRequest && setStage.request) {
    // Mongo no admite escribir 'request' y 'request.events' a la vez: el evento se añade al objeto completo.
    const events = [...(fullRequest.events ?? []), patch.pushEvent].slice(-MAX_EVENTS)
    setStage.request = { $literal: stripUndefined({ ...fullRequest, events }) }
  } else if (patch.pushEvent) {
    setStage['request.events'] = {
      $slice: [{ $concatArrays: [{ $ifNull: ['$request.events', []] }, [{ $literal: stripUndefined(patch.pushEvent) }]] }, -MAX_EVENTS],
    }
  }
  if (patch.pushNovedad) {
    setStage.novedades = { $concatArrays: [{ $ifNull: ['$novedades', []] }, [{ $literal: stripUndefined(patch.pushNovedad) }]] }
  }
  const stages: Document[] = []
  if (Object.keys(setStage).length) stages.push({ $set: setStage })
  if (unsetKeys.length) stages.push({ $unset: unsetKeys })
  return stages
}

async function tokens() {
  return (await getDb()).collection<TokenDoc>(TOKENS)
}

export const mongoTurnRequestRepo: TurnRequestRepo = {
  async getTurn(turnId, companyId) {
    const filter: Document = { id: turnId }
    if (companyId !== undefined) filter.companyId = companyId
    return (await (await getTurnsCollection()).findOne(filter as never, NO_ID)) as unknown as Turn | null
  },
  async getTurnByRequestId(requestId) {
    return (await (await getTurnsCollection()).findOne({ 'request.id': requestId } as never, NO_ID)) as unknown as Turn | null
  },
  async cas(filter, patch) {
    const pipeline = buildMongoPipeline(patch)
    if (!pipeline.length) return null
    return (await (await getTurnsCollection()).findOneAndUpdate(buildMongoFilter(filter) as never, pipeline as never, {
      returnDocument: 'after', projection: { _id: 0 },
    })) as unknown as Turn | null
  },
  async insertToken(doc) {
    await (await tokens()).insertOne({ ...doc } as never)
  },
  async findToken(tokenHash) {
    return (await (await tokens()).findOne({ tokenHash }, NO_ID)) as TokenDoc | null
  },
  async markTokenUsed(tokenHash, decision, at) {
    return (await (await tokens()).findOneAndUpdate(
      { tokenHash, usedAt: { $exists: false } },
      { $set: { usedAt: at, usedDecision: decision } },
      { returnDocument: 'after', projection: { _id: 0 } },
    )) as TokenDoc | null
  },
  async revertTokenUsed(tokenHash) {
    await (await tokens()).updateOne({ tokenHash }, { $unset: { usedAt: '', usedDecision: '' } })
  },
  async deleteTokensByRequest(requestId) {
    await (await tokens()).deleteMany({ requestId })
  },
  async findPendingByPhone(companyId, phone) {
    const filter: Document = { 'request.waTo': phone, 'request.status': 'enviada' }
    if (companyId !== null) filter.companyId = companyId
    return (await (await getTurnsCollection()).find(filter as never).project({ _id: 0 }).limit(10).toArray()) as unknown as Turn[]
  },
  async findByWaMessageId(waMessageId, companyId) {
    const filter: Document = { 'request.waMessageId': waMessageId }
    if (companyId !== null) filter.companyId = companyId
    return (await (await getTurnsCollection()).findOne(filter as never, NO_ID)) as unknown as Turn | null
  },
  async listBoard(q: BoardQuery) {
    const statusClauses: Document[] = [{ 'request.status': { $in: q.statuses } }]
    // Vencimiento perezoso: una 'enviada' ya vencida cuenta como 'vencida' aunque el job no haya pasado.
    if (q.statuses.includes('vencida')) statusClauses.push({ 'request.status': 'enviada', 'request.expiresAt': { $lte: q.nowIso } })
    const filter: Document = { companyId: q.companyId, fecha: { $gte: q.from, $lte: q.to }, $or: statusClauses }
    if (q.locationId) filter.locationId = q.locationId
    return (await (await getTurnsCollection()).find(filter as never).project({ _id: 0 }).sort({ fecha: 1, hora: 1 }).limit(q.limit).toArray()) as unknown as Turn[]
  },
  async findJobCandidates(kind: JobKind, nowIso, staleIso, limit) {
    const filter: Document = kind === 'notice' ? {} : { 'request.status': 'enviada' }
    Object.assign(filter, buildMongoFilter(
      kind === 'whatsapp' || kind === 'correo' ? { channelClaimable: { name: kind, nowIso, staleIso } }
        : kind === 'reminder' ? { reminderDue: { nowIso } } : { noticeClaimable: { staleIso } },
    ))
    return (await (await getTurnsCollection()).find(filter as never).project({ _id: 0 }).limit(limit).toArray()) as unknown as Turn[]
  },
  async findDue(nowIso, limit) {
    return (await (await getTurnsCollection()).find({ 'request.status': 'enviada', 'request.expiresAt': { $lte: nowIso } } as never)
      .project({ _id: 0 }).limit(limit).toArray()) as unknown as Turn[]
  },
}
