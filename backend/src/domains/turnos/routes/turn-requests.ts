/**
 * Solicitudes de turno (autenticado). Contratos en el plan 2026-12-12 §5.1.
 *
 *  POST /turn-requests                     → enviar una o varias (idempotente; el envío real es asíncrono)
 *  GET  /turn-requests                     → tablero de pendientes de respuesta
 *  POST /turn-requests/:turnId/cancel      → cancelar la solicitud vigente
 *
 * La empresa sale SIEMPRE del usuario autenticado (nunca de body/query). Con TURN_REQUESTS_ENABLED=false
 * responde 503 FEATURE_DISABLED. Las dependencias se inyectan para poder probar sin Mongo.
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import { isTurnRequestsEnabled } from '../../../core/config.js'
import {
  MAX_TURNS_PER_REQUEST, MIN_CUSTOM_EXPIRY_MS, cancelRequest, canManageTurnRequests, createTurnRequests,
  toBoardItem, toPublicView, type RequestChannelInput,
} from '../lib/turn-requests.js'
import type { TurnRequestRepo } from '../lib/turn-requests-repo.js'
import type { TurnRequestStatus } from '../types.js'

export type TurnRequestActor = {
  id: string
  companyId: string
  role: string
  cargo?: string
  nombreCompleto?: string
  /** Niveles efectivos de permisos (para canManageTurnRequests). */
  levels: Record<string, string>
  timezone?: string
}

export type TurnRequestsDeps = {
  repo: TurnRequestRepo
  loadActor(userId: string, tokenCompanyId: string): Promise<TurnRequestActor | null>
  getWorker(userId: string, companyId: string): Promise<{ id: string; nombreCompleto?: string; telefono?: string; correo?: string } | null>
  normalizePhone(raw: string): string
  whatsappEnabled(): boolean
  /** Despierta el despacho (correo inmediato, WhatsApp local o aviso al principal). No debe lanzar. */
  kickDispatch(): void
  now(): number
  appPublicUrl(): string | undefined
}

const ALL_STATUSES: TurnRequestStatus[] = ['enviada', 'aceptada', 'rechazada', 'vencida', 'cancelada']
const CHANNELS: RequestChannelInput[] = ['whatsapp', 'correo', 'enlace']
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

const bad = (res: Response, code: string, message: string, status = 400) => { res.status(status).json({ code, message }) }

function dayInZone(ms: number, timezone = 'America/Bogota'): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)) }
  catch { return new Date(ms).toISOString().slice(0, 10) }
}
const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

export function createTurnRequestsRouter(deps: TurnRequestsDeps): Router {
  const router = Router()

  // Feature flag, usuario y permiso (en este orden).
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!isTurnRequestsEnabled()) { bad(res, 'FEATURE_DISABLED', 'El envío de solicitudes está desactivado temporalmente.', 503); return }
      const auth = req.authUser
      if (!auth) { res.status(401).json({ message: 'Sesion no valida.' }); return }
      const actor = await deps.loadActor(auth.userId, auth.companyId)
      if (!actor || !actor.companyId || !canManageTurnRequests(actor, actor.levels)) {
        bad(res, 'FORBIDDEN', 'No tienes permisos para enviar solicitudes de turno.', 403)
        return
      }
      ;(req as Request & { turnRequestActor?: TurnRequestActor }).turnRequestActor = actor
      next()
    } catch (error) { next(error) }
  })
  const actorOf = (req: Request) => (req as Request & { turnRequestActor: TurnRequestActor }).turnRequestActor

  router.post('/', async (req, res, next) => {
    try {
      const actor = actorOf(req)
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      const rawIds = body.turnIds
      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > MAX_TURNS_PER_REQUEST
        || rawIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 100)) {
        bad(res, 'INVALID_BODY', `"turnIds" debe tener entre 1 y ${MAX_TURNS_PER_REQUEST} identificadores.`)
        return
      }
      const turnIds = [...new Set(rawIds as string[])]
      let channels: RequestChannelInput[] = ['whatsapp', 'correo']
      if (body.channels !== undefined && body.channels !== null) {
        if (!Array.isArray(body.channels) || body.channels.length === 0 || body.channels.some((c) => !CHANNELS.includes(c as RequestChannelInput))) {
          bad(res, 'INVALID_BODY', '"channels" admite whatsapp, correo y enlace.')
          return
        }
        channels = [...new Set(body.channels as RequestChannelInput[])]
      }
      const nowMs = deps.now()
      let requestedExpiresAt: string | undefined
      if (body.expiresAt !== undefined && body.expiresAt !== null) {
        const ms = typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN
        if (!Number.isFinite(ms) || ms <= nowMs + MIN_CUSTOM_EXPIRY_MS) {
          bad(res, 'INVALID_BODY', '"expiresAt" debe ser una fecha ISO al menos 15 minutos en el futuro.')
          return
        }
        requestedExpiresAt = new Date(ms).toISOString()
      }
      let message: string | undefined
      if (body.message !== undefined && body.message !== null) {
        if (typeof body.message !== 'string' || body.message.length > 1000) { bad(res, 'INVALID_BODY', '"message" admite como máximo 1000 caracteres.'); return }
        message = body.message.trim() || undefined
      }
      if (body.resend !== undefined && typeof body.resend !== 'boolean') { bad(res, 'INVALID_BODY', '"resend" debe ser verdadero o falso.'); return }

      const out = await createTurnRequests(deps.repo, {
        companyId: actor.companyId,
        timezone: actor.timezone,
        actor: { id: actor.id, name: actor.nombreCompleto },
        nowMs,
        whatsappEnabled: deps.whatsappEnabled(),
        getWorker: (id) => deps.getWorker(id, actor.companyId),
        normalizePhone: deps.normalizePhone,
        appPublicUrl: deps.appPublicUrl(),
      }, { turnIds, channels, requestedExpiresAt, message, resend: body.resend === true })

      // El envío real es asíncrono: la respuesta no espera a WhatsApp ni al correo.
      if (out.results.some((r) => r.ok && !r.deduped)) deps.kickDispatch()
      res.setHeader('Cache-Control', 'no-store')
      res.json(out)
    } catch (error) { next(error) }
  })

  router.get('/', async (req, res, next) => {
    try {
      const actor = actorOf(req)
      const q = req.query as Record<string, unknown>
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
      let statuses: TurnRequestStatus[] = ['enviada', 'rechazada', 'vencida']
      if (str(q.status)) {
        statuses = str(q.status)!.split(',').map((s) => s.trim()).filter(Boolean) as TurnRequestStatus[]
        if (!statuses.length || statuses.some((s) => !ALL_STATUSES.includes(s))) { bad(res, 'INVALID_QUERY', '"status" admite enviada, aceptada, rechazada, vencida y cancelada.'); return }
      }
      const nowMs = deps.now()
      const today = dayInZone(nowMs, actor.timezone)
      const from = str(q.from) ?? shiftDay(today, -1)
      const to = str(q.to) ?? shiftDay(today, 14)
      if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) { bad(res, 'INVALID_QUERY', '"from" y "to" deben ser fechas YYYY-MM-DD (from ≤ to).'); return }
      let limit = 200
      if (q.limit !== undefined) {
        limit = Number(q.limit)
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) { bad(res, 'INVALID_QUERY', '"limit" debe estar entre 1 y 500.'); return }
      }
      const locationId = str(q.locationId)
      // La empresa SIEMPRE es la del usuario autenticado; un companyId en la query se ignora.
      const turns = await deps.repo.listBoard({ companyId: actor.companyId, statuses, from, to, locationId, limit, nowIso: new Date(nowMs).toISOString() })
      const items = turns
        .map((t) => toBoardItem(t, nowMs))
        .filter((i): i is NonNullable<typeof i> => Boolean(i) && statuses.includes(i!.request.status))
      const counts = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<TurnRequestStatus, number>
      for (const i of items) counts[i.request.status]++
      res.setHeader('Cache-Control', 'no-store')
      res.json({ items, counts, serverTime: new Date(nowMs).toISOString() })
    } catch (error) { next(error) }
  })

  router.post('/:turnId/cancel', async (req, res, next) => {
    try {
      const actor = actorOf(req)
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
      let note: string | undefined
      if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== 'string' || body.reason.length > 200) { bad(res, 'INVALID_BODY', '"reason" admite como máximo 200 caracteres.'); return }
        note = body.reason.trim() || undefined
      }
      const out = await cancelRequest(deps.repo, {
        turnId: String(req.params.turnId), companyId: actor.companyId, reason: 'manual', byUserId: actor.id, note, nowMs: deps.now(),
      })
      if (!out.ok) {
        if (out.status === 404) bad(res, 'NOT_FOUND', 'El turno no existe, no es de tu empresa o no tiene solicitud.', 404)
        else bad(res, 'INVALID_STATE', 'La solicitud ya no está pendiente.', 409)
        return
      }
      res.json({ request: toPublicView(out.turn.request!, deps.now()) })
    } catch (error) { next(error) }
  })

  return router
}

