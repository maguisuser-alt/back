/**
 * Plazos de un turno, puros (sin base de datos) para poder probarlos:
 *
 *  - Plazo para confirmar: se define al registrar el turno (minutos antes del inicio) y es el
 *    mismo que se envía en la citación. Pasado el plazo el trabajador ya no puede confirmar
 *    desde la app (el supervisor sí puede registrar la respuesta en su nombre).
 *  - Al llegar la hora de fin:
 *      · sin entrada marcada → "no_asistio" (no confirmó a tiempo, o confirmó y no llegó);
 *      · con entrada y sin salida → el turno se cierra solo a la hora de fin, y el botón de
 *        salida sigue disponible un tiempo (lateExitUntil) solo si el trabajador está en el
 *        punto de operación.
 *
 * Los turnos viejos (sin confirmMinutesBefore) conservan el plazo solo informativo de antes:
 * su confirmedDeadline se calculaba sin la zona horaria de la empresa.
 */
import { zonedTimeToMs } from './geo.js'
import { turnRangeMs } from './shift-time.js'
import type { Turn, TurnStatus } from '../types.js'

export const DEFAULT_CONFIRM_MINUTES = 30
export const MIN_CONFIRM_MINUTES = 15
export const MAX_CONFIRM_MINUTES = 24 * 60
/** Tiempo que el botón de salida sigue disponible tras el cierre automático (si la empresa no fija otro). */
export const DEFAULT_LATE_EXIT_MINUTES = 120
/** Solo se marcan "no asistió" los turnos que terminaron hace menos de esto (no se reescribe el historial viejo). */
export const NO_SHOW_LOOKBACK_MS = 3 * 24 * 3_600_000

/** Estados en los que el turno sigue esperando que el trabajador llegue. */
export const AWAITING_ARRIVAL: TurnStatus[] = ['pendiente', 'asignado', 'confirmado']

/**
 * Minutos antes del inicio para confirmar. Acepta `confirmMinutesBefore` o el antiguo
 * `confirmHoursLimit` (en horas). Devuelve null si el valor viene pero no es válido.
 */
export function parseConfirmMinutes(body: { confirmMinutesBefore?: unknown; confirmHoursLimit?: unknown }): number | null {
  let minutes: number
  if (body.confirmMinutesBefore !== undefined && body.confirmMinutesBefore !== null && body.confirmMinutesBefore !== '') {
    minutes = Number(body.confirmMinutesBefore)
  } else if (body.confirmHoursLimit !== undefined && body.confirmHoursLimit !== null && body.confirmHoursLimit !== '') {
    minutes = Number(body.confirmHoursLimit) * 60
  } else {
    return DEFAULT_CONFIRM_MINUTES
  }
  if (!Number.isFinite(minutes)) return null
  minutes = Math.round(minutes)
  if (minutes < MIN_CONFIRM_MINUTES || minutes > MAX_CONFIRM_MINUTES) return null
  return minutes
}

/**
 * Hora límite para confirmar (ISO): inicio − minutos, en la zona de la empresa.
 * Si ya pasó (turno registrado con poca anticipación), el límite es el inicio del turno.
 */
export function computeConfirmDeadline(fecha: string, hora: string, timezone: string, minutes: number, nowMs: number): string | undefined {
  const startMs = zonedTimeToMs(fecha, hora, timezone)
  if (!Number.isFinite(startMs)) return undefined
  let deadlineMs = startMs - minutes * 60_000
  if (deadlineMs <= nowMs) deadlineMs = startMs
  return new Date(deadlineMs).toISOString()
}

/**
 * Hora límite efectiva para confirmar (ms), o null si el turno no la exige (turnos viejos).
 * Con una citación vigente manda su vencimiento, que es el que recibió el trabajador.
 */
export function confirmDeadlineMs(turn: Pick<Turn, 'confirmMinutesBefore' | 'confirmedDeadline' | 'request'>): number | null {
  if (!turn.confirmMinutesBefore) return null
  const req = turn.request
  const iso = req && req.status !== 'cancelada' ? req.expiresAt : turn.confirmedDeadline
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : null
}

/** true si el trabajador ya no puede confirmar por su cuenta. */
export function isConfirmWindowClosed(turn: Pick<Turn, 'confirmMinutesBefore' | 'confirmedDeadline' | 'request'>, nowMs: number): boolean {
  const ms = confirmDeadlineMs(turn)
  return ms !== null && nowMs > ms
}

export type EndOfTurnAction =
  | { kind: 'no_asistio'; reason: 'sin_confirmar' | 'sin_entrada'; endMs: number }
  | { kind: 'auto_close'; endMs: number }
  | null

/** Qué hacer con un turno cuando pasa su hora de fin (null = nada todavía). */
export function endOfTurnAction(
  turn: Pick<Turn, 'estado' | 'fecha' | 'hora' | 'horaFin' | 'attendance'>,
  timezone: string,
  nowMs: number,
): EndOfTurnAction {
  const range = turnRangeMs(turn, timezone)
  if (!range || nowMs < range.endMs) return null
  const hasIn = Boolean(turn.attendance?.checkIn)
  const hasOut = Boolean(turn.attendance?.checkOut)
  if (!hasIn) {
    if (!AWAITING_ARRIVAL.includes(turn.estado)) return null
    if (nowMs - range.endMs > NO_SHOW_LOOKBACK_MS) return null
    return { kind: 'no_asistio', reason: turn.estado === 'confirmado' ? 'sin_entrada' : 'sin_confirmar', endMs: range.endMs }
  }
  if (!hasOut && (turn.estado === 'en_proceso' || turn.estado === 'confirmado')) return { kind: 'auto_close', endMs: range.endMs }
  return null
}

/** true si el turno ya terminó (no admite marcar entrada). */
export function hasTurnEnded(turn: Pick<Turn, 'estado' | 'fecha' | 'hora' | 'horaFin'>, timezone: string, nowMs: number): boolean {
  if (turn.estado === 'no_asistio') return true
  const range = turnRangeMs(turn, timezone)
  return Boolean(range && nowMs >= range.endMs)
}

/** true si el turno se cerró solo y el botón de salida sigue disponible. */
export function isLateExitOpen(turn: Pick<Turn, 'attendance'>, nowMs: number): boolean {
  const a = turn.attendance
  if (!a?.checkIn || a.checkOut?.method !== 'auto' || !a.lateExitUntil) return false
  const until = Date.parse(a.lateExitUntil)
  return Number.isFinite(until) && nowMs <= until
}
