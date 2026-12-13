import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.js'

const w = await import('./attendance-window.ts')
const { applyTurnStatusChange } = await import('./turn-status.ts')
const { computeExpiry } = await import('./turn-requests.ts')

const TZ = 'America/Bogota' // UTC-5
// Turno del 13/12 de 08:00 a 16:00 en Bogotá = 13:00Z a 21:00Z
const START = Date.parse('2026-12-13T13:00:00.000Z')
const END = Date.parse('2026-12-13T21:00:00.000Z')
const base = (over: Partial<Turn> = {}): Turn => ({
  id: 't1', companyId: 'c1', titulo: 'Bodega', fecha: '2026-12-13', hora: '08:00', horaFin: '16:00', estado: 'asignado',
  creadoPorUserId: 's1', assignedToUserId: 'w1', createdAt: '', updatedAt: '', ...over,
} as Turn)

test('plazo en minutos: por defecto 30, acepta horas antiguas y rechaza valores fuera de rango', () => {
  assert.equal(w.parseConfirmMinutes({}), 30)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: 45 }), 45)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: '60' }), 60)
  assert.equal(w.parseConfirmMinutes({ confirmHoursLimit: 4 }), 240)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: 30, confirmHoursLimit: 4 }), 30)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: 5 }), null)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: 2000 }), null)
  assert.equal(w.parseConfirmMinutes({ confirmMinutesBefore: 'x' }), null)
})

test('hora límite en la zona de la empresa; si ya pasó, es el inicio', () => {
  assert.equal(w.computeConfirmDeadline('2026-12-13', '08:00', TZ, 30, START - 86_400_000), '2026-12-13T12:30:00.000Z')
  assert.equal(w.computeConfirmDeadline('2026-12-13', '08:00', TZ, 30, START - 10 * 60_000), '2026-12-13T13:00:00.000Z')
})

test('la citación vence a la misma hora límite (minutos antes del inicio)', () => {
  const r = computeExpiry({ fecha: '2026-12-13', hora: '08:00', timezone: TZ, confirmMinutesBefore: 30, confirmHoursLimit: 1, nowMs: START - 86_400_000 })
  assert.ok(r.ok)
  assert.equal(r.ok && r.expiresAt, '2026-12-13T12:30:00.000Z')
})

test('solo los turnos nuevos exigen el plazo; manda el vencimiento de la citación vigente', () => {
  assert.equal(w.confirmDeadlineMs(base({ confirmedDeadline: '2026-12-13T12:30:00.000Z' })), null)
  const t = base({ confirmMinutesBefore: 30, confirmedDeadline: '2026-12-13T12:30:00.000Z' })
  assert.equal(w.confirmDeadlineMs(t), Date.parse('2026-12-13T12:30:00.000Z'))
  t.request = { status: 'enviada', expiresAt: '2026-12-13T12:40:00.000Z' } as Turn['request']
  assert.equal(w.confirmDeadlineMs(t), Date.parse('2026-12-13T12:40:00.000Z'))
  t.request = { status: 'cancelada', expiresAt: '2026-12-13T12:40:00.000Z' } as Turn['request']
  assert.equal(w.confirmDeadlineMs(t), Date.parse('2026-12-13T12:30:00.000Z'))
  assert.equal(w.isConfirmWindowClosed(t, Date.parse('2026-12-13T12:31:00.000Z')), true)
  assert.equal(w.isConfirmWindowClosed(t, Date.parse('2026-12-13T12:29:00.000Z')), false)
})

test('el trabajador no confirma fuera de plazo; el supervisor sí en su nombre', () => {
  const late = Date.parse('2026-12-13T12:45:00.000Z')
  const t = base({ confirmMinutesBefore: 30, confirmedDeadline: '2026-12-13T12:30:00.000Z' })
  const r = applyTurnStatusChange({ turn: t, estado: 'confirmado', actor: { id: 'w1' }, isManager: false, nowMs: late })
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.code, 'CONFIRM_WINDOW_CLOSED')
  assert.equal(t.estado, 'asignado')
  // Rechazar sigue permitido
  const rej = applyTurnStatusChange({ turn: base({ confirmMinutesBefore: 30, confirmedDeadline: '2026-12-13T12:30:00.000Z' }), estado: 'rechazado', rejectionReason: 'Enfermo', actor: { id: 'w1' }, isManager: false, nowMs: late })
  assert.equal(rej.ok, true)
  const sup = applyTurnStatusChange({ turn: t, estado: 'confirmado', actor: { id: 's1' }, isManager: true, nowMs: late })
  assert.equal(sup.ok, true)
  assert.equal(t.estado, 'confirmado')
  // Dentro del plazo, como siempre
  const ok = applyTurnStatusChange({ turn: base({ confirmMinutesBefore: 30, confirmedDeadline: '2026-12-13T12:30:00.000Z' }), estado: 'confirmado', actor: { id: 'w1' }, isManager: false, nowMs: Date.parse('2026-12-13T12:00:00.000Z') })
  assert.equal(ok.ok, true)
  // Turnos viejos: el plazo sigue siendo informativo
  const old = applyTurnStatusChange({ turn: base({ confirmedDeadline: '2026-12-13T08:00:00.000Z' }), estado: 'confirmado', actor: { id: 'w1' }, isManager: false, nowMs: late })
  assert.equal(old.ok, true)
})

test('un turno "no asistió" ya no lo responde el trabajador', () => {
  const r = applyTurnStatusChange({ turn: base({ estado: 'no_asistio' }), estado: 'confirmado', actor: { id: 'w1' }, isManager: false, nowMs: END + 1 })
  assert.equal(!r.ok && r.code, 'TURN_ENDED')
})

test('a la hora de fin: sin entrada → no asistió (sin confirmar o sin entrada)', () => {
  assert.equal(w.endOfTurnAction(base(), TZ, END - 1), null)
  assert.deepEqual(w.endOfTurnAction(base(), TZ, END), { kind: 'no_asistio', reason: 'sin_confirmar', endMs: END })
  assert.deepEqual(w.endOfTurnAction(base({ estado: 'confirmado' }), TZ, END + 60_000), { kind: 'no_asistio', reason: 'sin_entrada', endMs: END })
  assert.equal(w.endOfTurnAction(base({ estado: 'rechazado' }), TZ, END + 60_000), null)
  // Historial viejo: no se reescribe
  assert.equal(w.endOfTurnAction(base(), TZ, END + w.NO_SHOW_LOOKBACK_MS + 1), null)
  // Sin hora de fin no se decide nada
  assert.equal(w.endOfTurnAction(base({ horaFin: undefined }), TZ, END + 60_000), null)
})

test('a la hora de fin: con entrada y sin salida → cierre automático; con salida → nada', () => {
  const checkIn = { action: 'entrada', markedAt: '2026-12-13T13:00:00.000Z', method: 'pin', credentialId: 'none' } as never
  assert.deepEqual(w.endOfTurnAction(base({ estado: 'en_proceso', attendance: { checkIn } }), TZ, END), { kind: 'auto_close', endMs: END })
  assert.equal(w.endOfTurnAction(base({ estado: 'en_proceso', attendance: { checkIn } }), TZ, END - 1), null)
  const checkOut = { action: 'salida', markedAt: '2026-12-13T20:00:00.000Z', method: 'pin', credentialId: 'none' } as never
  assert.equal(w.endOfTurnAction(base({ estado: 'finalizado', attendance: { checkIn, checkOut } }), TZ, END + 1), null)
})

test('turno nocturno: el fin cae al día siguiente', () => {
  const night = base({ hora: '22:00', horaFin: '06:00' })
  const endNight = Date.parse('2026-12-14T11:00:00.000Z')
  assert.equal(w.endOfTurnAction(night, TZ, endNight - 1), null)
  assert.equal(w.endOfTurnAction(night, TZ, endNight)?.kind, 'no_asistio')
  assert.equal(w.hasTurnEnded(night, TZ, endNight - 1), false)
  assert.equal(w.hasTurnEnded(night, TZ, endNight), true)
})

test('salida tras el cierre: solo con salida automática y dentro de la ventana', () => {
  const checkIn = { action: 'entrada', markedAt: '2026-12-13T13:00:00.000Z', method: 'pin', credentialId: 'none' } as never
  const auto = { action: 'salida', markedAt: '2026-12-13T21:00:00.000Z', method: 'auto', credentialId: 'system' } as never
  const manual = { action: 'salida', markedAt: '2026-12-13T20:00:00.000Z', method: 'pin', credentialId: 'none' } as never
  const until = '2026-12-13T23:00:00.000Z'
  assert.equal(w.isLateExitOpen(base({ attendance: { checkIn, checkOut: auto, lateExitUntil: until } }), END + 60_000), true)
  assert.equal(w.isLateExitOpen(base({ attendance: { checkIn, checkOut: auto, lateExitUntil: until } }), Date.parse(until) + 1), false)
  assert.equal(w.isLateExitOpen(base({ attendance: { checkIn, checkOut: manual, lateExitUntil: until } }), END + 60_000), false)
  assert.equal(w.isLateExitOpen(base({ attendance: { checkIn, checkOut: auto } }), END + 60_000), false)
})

test('no se marca entrada en un turno terminado o "no asistió"', () => {
  assert.equal(w.hasTurnEnded(base(), TZ, END - 1), false)
  assert.equal(w.hasTurnEnded(base(), TZ, END), true)
  assert.equal(w.hasTurnEnded(base({ estado: 'no_asistio' }), TZ, START), true)
})
