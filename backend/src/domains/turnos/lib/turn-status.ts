/**
 * Cambio de estado de un turno (PATCH /turns/:id/status) separado de la ruta para poder probarlo.
 *
 *  - `applyTurnStatusChange` autoriza (canChangeTurnStatus) y muta el turno exactamente como lo
 *    hacía la ruta antes (firma de aprobación con entrada marcada, motivo y novedad de rechazo...).
 *  - `syncRequestAfterStatus` refleja la respuesta en `Turn.request` (§3, §5.3).
 */
import type { Turn, TurnNovedad, TurnStatus } from '../types.js'
import { applyResponse, canChangeTurnStatus, type StatusAuthDecision } from './turn-requests.js'
import type { TurnRequestRepo } from './turn-requests-repo.js'
import { confirmDeadlineMs } from './attendance-window.js'

export type StatusChangeParams = {
  turn: Turn
  estado: TurnStatus
  rejectionReason?: string
  novedad?: string
  actor: { id: string; nombreCompleto?: string }
  /** Admin, supervisor (rol o cargo) o módulo geolocalizacion/configuracion. */
  isManager: boolean
  nowMs?: number
}

export type StatusChangeResult =
  | { ok: false; status: 403; code: 'NOT_ASSIGNEE' | 'FORBIDDEN_STATUS'; message: string }
  | { ok: false; status: 409; code: 'CONFIRM_WINDOW_CLOSED' | 'TURN_ENDED'; message: string; deadline?: string }
  | { ok: true; decision: Extract<StatusAuthDecision, { ok: true }>; previousEstado: TurnStatus }

export function applyTurnStatusChange(p: StatusChangeParams): StatusChangeResult {
  const { turn, estado, actor } = p
  const decision = canChangeTurnStatus({ actor: { id: actor.id, isManager: p.isManager }, turn, estado })
  if (!decision.ok) return decision
  const previousEstado = turn.estado
  const nowMs = p.nowMs ?? Date.now()

  // El trabajador responde por su cuenta: no después de "no asistió" ni confirmando fuera de plazo.
  // (El supervisor sí puede registrar la respuesta en su nombre.)
  if (decision.mode === 'assignee' && !p.isManager) {
    if (turn.estado === 'no_asistio') {
      return { ok: false, status: 409, code: 'TURN_ENDED', message: 'Este turno ya terminó y quedó como "no asistió". Habla con tu supervisor.' }
    }
    const deadline = confirmDeadlineMs(turn)
    if (estado === 'confirmado' && turn.estado !== 'confirmado' && deadline !== null && nowMs > deadline) {
      return {
        ok: false, status: 409, code: 'CONFIRM_WINDOW_CLOSED', deadline: new Date(deadline).toISOString(),
        message: 'El plazo para confirmar este turno ya venció. Habla con tu supervisor.',
      }
    }
  }
  const nowIso = new Date(nowMs).toISOString()

  turn.estado = estado

  // Confirmación con entrada ya marcada: es la APROBACIÓN del supervisor (firma); sigue en_proceso.
  // Sin entrada: el empleado (o el supervisor en su nombre) confirma que asistirá.
  if (estado === 'confirmado') {
    if (turn.attendance?.checkIn) {
      turn.confirmedByUserId = actor.id
      turn.confirmedByUserName = actor.nombreCompleto
      turn.confirmedAt = nowIso
      turn.estado = 'en_proceso'
    } else {
      turn.estado = 'confirmado'
    }
  }

  if (estado === 'rechazado' && p.rejectionReason) {
    turn.rejectionReason = p.rejectionReason.trim()
    const nov: TurnNovedad = {
      id: `nov-${nowMs}`, tipo: 'rechazo', descripcion: p.rejectionReason.trim(),
      reportadoPor: actor.id, reportadoPorNombre: actor.nombreCompleto, createdAt: nowIso,
    }
    turn.novedades = [...(turn.novedades ?? []), nov]
  }

  if (p.novedad && p.novedad.trim()) {
    const nov: TurnNovedad = {
      id: `nov-${nowMs}`, tipo: estado === 'confirmado' ? 'ingreso' : 'durante', descripcion: p.novedad.trim(),
      reportadoPor: actor.id, reportadoPorNombre: actor.nombreCompleto, createdAt: nowIso,
    }
    turn.novedades = [...(turn.novedades ?? []), nov]
  }

  turn.updatedAt = nowIso
  return { ok: true, decision, previousEstado }
}

/**
 * Refleja en la solicitud la respuesta dada por la app o por un supervisor "en nombre de".
 * No hace nada si el estado no cambió (la tabla de gestión reenvía el mismo estado al editar),
 * si es la aprobación con entrada marcada, o si el turno no tiene solicitud.
 * Devuelve la solicitud actualizada o null.
 */
export async function syncRequestAfterStatus(
  repo: TurnRequestRepo,
  p: {
    turn: Turn
    previousEstado: TurnStatus
    estado: TurnStatus
    decision: Extract<StatusAuthDecision, { ok: true }>
    rejectionReason?: string
    actor: { id: string; nombreCompleto?: string }
    nowMs?: number
  },
): Promise<Turn['request'] | null> {
  const { turn } = p
  if (!turn.request || p.previousEstado === p.estado) return null
  if (p.estado !== 'confirmado' && p.estado !== 'rechazado') return null
  if (p.decision.mode !== 'assignee' && p.decision.mode !== 'manager_on_behalf') return null
  const onBehalf = p.decision.mode === 'manager_on_behalf'
  const res = await applyResponse(repo, {
    requestId: turn.request.id,
    decision: p.estado === 'confirmado' ? 'aceptar' : 'rechazar',
    via: onBehalf ? 'supervisor' : 'app',
    reason: p.rejectionReason,
    byUserId: p.actor.id,
    byUserName: p.actor.nombreCompleto,
    onBehalf,
    nowMs: p.nowMs ?? Date.now(),
    applyTurnEffects: false,
  })
  return res.ok ? (res.turn.request ?? null) : null
}
