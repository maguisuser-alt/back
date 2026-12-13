/**
 * Almacén de la solicitud de turno (interfaz + versión en memoria para pruebas).
 *
 * `Turn.request` solo se modifica con actualizaciones CONDICIONALES (`cas`):
 * el filtro incluye el id y el estado de la solicitud, así dos servidores o dos
 * respuestas simultáneas no se pisan (ADR 0005, R8). Las parches usan rutas con
 * punto ('request.status', 'estado'...). La implementación de Mongo vive en
 * turn-requests-mongo.ts.
 */
import type { Turn, TurnNovedad, TurnRequestChannelName, TurnRequestEvent, TurnRequestStatus, TurnStatus } from '../types.js'

export const MAX_EVENTS = 30

export type RequestPatch = {
  /** Rutas con punto → valor ('estado', 'request.status', 'request.channels.correo'...). Si se pone 'request' completo, no mezclar con rutas 'request.*'. */
  set?: Record<string, unknown>
  unset?: string[]
  /** Se añade a request.events (se conservan los 30 últimos). */
  pushEvent?: TurnRequestEvent
  /** Se añade a novedades. */
  pushNovedad?: TurnNovedad
}

export type CasFilter = {
  turnId?: string
  companyId?: string
  requestId?: string
  /** Para crear/reenviar: id de la solicitud que se espera; null = el turno no debe tener solicitud. */
  prevRequestId?: string | null
  requestStatusIn?: TurnRequestStatus[]
  estadoIn?: TurnStatus[]
  noCheckIn?: boolean
  /** request.expiresAt <= valor (ISO). */
  expiredBefore?: string
  /** Reclamo del canal: 'pendiente' con nextAttemptAt <= ahora, o 'enviando' con claimedAt <= staleIso (reclamo caducado). */
  channelClaimable?: { name: TurnRequestChannelName; nowIso: string; staleIso: string }
  /** El canal debe estar en este estado (solo quien lo reclamó escribe el resultado). */
  channelStatusIs?: { name: TurnRequestChannelName; status: string }
  /** Aviso al supervisor reclamable: 'pendiente' o 'enviando' con reclamo caducado. */
  noticeClaimable?: { staleIso: string }
  /** Recordatorio vencido: reminderAt <= ahora y aún sin reminderSentAt. */
  reminderDue?: { nowIso: string }
}

export type JobKind = 'whatsapp' | 'correo' | 'notice' | 'reminder'

export type TokenDoc = {
  tokenHash: string
  turnId: string
  requestId: string
  companyId: string
  expiresAt: Date
  usedAt?: Date
  usedDecision?: 'aceptar' | 'rechazar'
  createdAt: Date
}

export type BoardQuery = {
  companyId: string
  statuses: TurnRequestStatus[]
  from: string
  to: string
  locationId?: string
  limit: number
  /** Para el vencimiento perezoso: las 'enviada' vencidas también se devuelven si piden 'vencida'. */
  nowIso: string
}

export interface TurnRequestRepo {
  getTurn(turnId: string, companyId?: string): Promise<Turn | null>
  getTurnByRequestId(requestId: string): Promise<Turn | null>
  /** Aplica `patch` si el turno cumple `filter`; devuelve el turno ACTUALIZADO o null si no coincidió. */
  cas(filter: CasFilter, patch: RequestPatch): Promise<Turn | null>
  insertToken(doc: TokenDoc): Promise<void>
  findToken(tokenHash: string): Promise<TokenDoc | null>
  /** Marca el token como usado si aún no lo estaba (atómico). Devuelve null si ya estaba usado o no existe. */
  markTokenUsed(tokenHash: string, decision: 'aceptar' | 'rechazar', at: Date): Promise<TokenDoc | null>
  revertTokenUsed(tokenHash: string): Promise<void>
  deleteTokensByRequest(requestId: string): Promise<void>
  /** Solicitudes 'enviada' con waTo = phone (companyId null = cualquier empresa). */
  findPendingByPhone(companyId: string | null, phone: string): Promise<Turn[]>
  findByWaMessageId(waMessageId: string, companyId: string | null): Promise<Turn | null>
  listBoard(query: BoardQuery): Promise<Turn[]>
  /** Solicitudes 'enviada' con expiresAt <= nowIso (máx. `limit`). */
  findDue(nowIso: string, limit: number): Promise<Turn[]>
  /** Candidatos de los jobs de despacho (se reclaman luego con `cas` + el filtro de reclamo). */
  findJobCandidates(kind: JobKind, nowIso: string, staleIso: string, limit: number): Promise<Turn[]>
}

// ── Utilidades puras (las usa la versión en memoria y las pruebas) ──────────

function setPath(obj: any, path: string, value: unknown): void {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] === null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {}
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
}

function unsetPath(obj: any, path: string): void {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    cur = cur?.[keys[i]]
    if (cur === null || cur === undefined) return
  }
  delete cur[keys[keys.length - 1]]
}

function channelClaimable(ch: { status: string; nextAttemptAt?: string; claimedAt?: string }, nowIso: string, staleIso: string): boolean {
  if (ch.status === 'pendiente') return (ch.nextAttemptAt ?? '') <= nowIso
  if (ch.status === 'enviando') return (ch.claimedAt ?? '') <= staleIso
  return false
}

/** ¿El turno cumple el filtro? (misma semántica que el filtro de Mongo.) */
export function matchesFilter(turn: Turn, f: CasFilter): boolean {
  if (f.turnId !== undefined && turn.id !== f.turnId) return false
  if (f.companyId !== undefined && turn.companyId !== f.companyId) return false
  if (f.requestId !== undefined && turn.request?.id !== f.requestId) return false
  if (f.prevRequestId === null && turn.request?.id) return false
  if (typeof f.prevRequestId === 'string' && turn.request?.id !== f.prevRequestId) return false
  if (f.requestStatusIn && !(turn.request && f.requestStatusIn.includes(turn.request.status))) return false
  if (f.estadoIn && !f.estadoIn.includes(turn.estado)) return false
  if (f.noCheckIn && turn.attendance?.checkIn) return false
  if (f.expiredBefore !== undefined && !(turn.request && turn.request.expiresAt <= f.expiredBefore)) return false
  if (f.channelClaimable) {
    const ch = turn.request?.channels?.[f.channelClaimable.name]
    if (!ch || !channelClaimable(ch, f.channelClaimable.nowIso, f.channelClaimable.staleIso)) return false
  }
  if (f.channelStatusIs && turn.request?.channels?.[f.channelStatusIs.name]?.status !== f.channelStatusIs.status) return false
  if (f.noticeClaimable) {
    const n = turn.request?.supervisorNotice
    if (!n || !(n.status === 'pendiente' || (n.status === 'enviando' && (n.claimedAt ?? '') <= f.noticeClaimable.staleIso))) return false
  }
  if (f.reminderDue) {
    const r = turn.request
    if (!r || !r.reminderAt || r.reminderAt > f.reminderDue.nowIso || r.reminderSentAt) return false
  }
  return true
}

/** Aplica un parche a una copia del turno (misma semántica que el update de Mongo). */
export function applyPatch(turn: Turn, patch: RequestPatch): Turn {
  const next: any = structuredClone(turn)
  for (const [k, v] of Object.entries(patch.set ?? {})) setPath(next, k, structuredClone(v))
  for (const k of patch.unset ?? []) unsetPath(next, k)
  if (patch.pushEvent && next.request) {
    next.request.events = [...(next.request.events ?? []), structuredClone(patch.pushEvent)].slice(-MAX_EVENTS)
  }
  if (patch.pushNovedad) next.novedades = [...(next.novedades ?? []), structuredClone(patch.pushNovedad)]
  return next as Turn
}

// ── Versión en memoria (pruebas) ────────────────────────────────────────────

export class MemoryTurnRequestRepo implements TurnRequestRepo {
  turns = new Map<string, Turn>()
  tokens = new Map<string, TokenDoc>()
  /** Cuántas veces se consultó el almacén (comprobar que el formato inválido no toca la base). */
  reads = 0

  add(turn: Turn): Turn { this.turns.set(turn.id, structuredClone(turn)); return turn }
  get(turnId: string): Turn { return structuredClone(this.turns.get(turnId)!) }

  async getTurn(turnId: string, companyId?: string) {
    this.reads++
    const t = this.turns.get(turnId)
    if (!t || (companyId !== undefined && t.companyId !== companyId)) return null
    return structuredClone(t)
  }
  async getTurnByRequestId(requestId: string) {
    this.reads++
    const t = [...this.turns.values()].find((x) => x.request?.id === requestId)
    return t ? structuredClone(t) : null
  }
  async cas(filter: CasFilter, patch: RequestPatch) {
    const hit = [...this.turns.values()].find((t) => matchesFilter(t, filter))
    if (!hit) return null
    const next = applyPatch(hit, patch)
    this.turns.set(next.id, next)
    return structuredClone(next)
  }
  async insertToken(doc: TokenDoc) {
    if (this.tokens.has(doc.tokenHash)) throw new Error('duplicate key')
    this.tokens.set(doc.tokenHash, structuredClone(doc))
  }
  async findToken(tokenHash: string) {
    this.reads++
    const t = this.tokens.get(tokenHash)
    return t ? structuredClone(t) : null
  }
  async markTokenUsed(tokenHash: string, decision: 'aceptar' | 'rechazar', at: Date) {
    const t = this.tokens.get(tokenHash)
    if (!t || t.usedAt) return null
    t.usedAt = at
    t.usedDecision = decision
    return structuredClone(t)
  }
  async revertTokenUsed(tokenHash: string) {
    const t = this.tokens.get(tokenHash)
    if (t) { delete t.usedAt; delete t.usedDecision }
  }
  async deleteTokensByRequest(requestId: string) {
    for (const [h, t] of this.tokens) if (t.requestId === requestId) this.tokens.delete(h)
  }
  async findPendingByPhone(companyId: string | null, phone: string) {
    return [...this.turns.values()]
      .filter((t) => t.request?.status === 'enviada' && t.request.waTo === phone && (companyId === null || t.companyId === companyId))
      .map((t) => structuredClone(t))
  }
  async findByWaMessageId(waMessageId: string, companyId: string | null) {
    const t = [...this.turns.values()].find((x) => x.request?.waMessageId === waMessageId && (companyId === null || x.companyId === companyId))
    return t ? structuredClone(t) : null
  }
  async listBoard(q: BoardQuery) {
    const wantExpired = q.statuses.includes('vencida')
    return [...this.turns.values()]
      .filter((t) => {
        const r = t.request
        if (!r || t.companyId !== q.companyId) return false
        if (t.fecha < q.from || t.fecha > q.to) return false
        if (q.locationId && t.locationId !== q.locationId) return false
        if (q.statuses.includes(r.status)) return true
        return wantExpired && r.status === 'enviada' && r.expiresAt <= q.nowIso
      })
      .sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora))
      .slice(0, q.limit)
      .map((t) => structuredClone(t))
  }
  async findDue(nowIso: string, limit: number) {
    return [...this.turns.values()]
      .filter((t) => t.request?.status === 'enviada' && t.request.expiresAt <= nowIso)
      .slice(0, limit)
      .map((t) => structuredClone(t))
  }
  async findJobCandidates(kind: JobKind, nowIso: string, staleIso: string, limit: number) {
    const pick = (t: Turn): boolean => {
      const r = t.request
      if (!r) return false
      if (kind === 'whatsapp' || kind === 'correo') {
        return r.status === 'enviada' && matchesFilter(t, { channelClaimable: { name: kind, nowIso, staleIso } })
      }
      if (kind === 'reminder') return r.status === 'enviada' && matchesFilter(t, { reminderDue: { nowIso } })
      return matchesFilter(t, { noticeClaimable: { staleIso } })
    }
    return [...this.turns.values()].filter(pick).slice(0, limit).map((t) => structuredClone(t))
  }
}
