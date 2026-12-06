import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calcularResumenSesion, debeRegistrarIngresoQr, parseClientSavedAt, resolverConfirmacion } from './attendance-confirm.js'

const T = (iso: string) => Date.parse(iso)

test('una excusa aprobada (justificado) no baja a ausente ni a tardanza', () => {
  const j = { estado: 'justificado' as const, confirmadoPorDocenteA: '2026-12-07T12:00:00Z' }
  assert.deepEqual(resolverConfirmacion(j, 'ausente', null), { accion: 'omitir', motivo: 'justificado' })
  assert.deepEqual(resolverConfirmacion(j, 'tardanza', null), { accion: 'omitir', motivo: 'justificado' })
  assert.deepEqual(resolverConfirmacion(j, 'excusa_pendiente', null), { accion: 'omitir', motivo: 'justificado' })
})

test('justificado → presente sí se aplica (el alumno vino)', () => {
  assert.deepEqual(resolverConfirmacion({ estado: 'justificado' }, 'presente', null), { accion: 'aplicar' })
})

test('la confirmación más reciente gana sobre una cola offline vieja', () => {
  const guardado = { estado: 'presente' as const, confirmadoPorDocenteA: '2026-12-07T14:00:00Z' }
  assert.deepEqual(resolverConfirmacion(guardado, 'ausente', T('2026-12-07T13:05:00Z')), { accion: 'omitir', motivo: 'confirmacion_mas_reciente' })
  assert.deepEqual(resolverConfirmacion(guardado, 'ausente', T('2026-12-07T14:30:00Z')), { accion: 'aplicar' })
  assert.deepEqual(resolverConfirmacion(guardado, 'ausente', T('2026-12-07T14:00:00Z')), { accion: 'aplicar' }, 'mismo instante: se aplica')
})

test('sin clientSavedAt (clientes antiguos) se aplica como antes', () => {
  assert.deepEqual(resolverConfirmacion({ estado: 'presente', confirmadoPorDocenteA: '2030-01-01T00:00:00Z' }, 'ausente', null), { accion: 'aplicar' })
  assert.deepEqual(resolverConfirmacion(null, 'ausente', null), { accion: 'aplicar' })
})

test('parseClientSavedAt ignora valores inválidos o del futuro', () => {
  const now = T('2026-12-07T15:00:00Z')
  assert.equal(parseClientSavedAt('2026-12-07T13:05:12.000Z', now), T('2026-12-07T13:05:12.000Z'))
  assert.equal(parseClientSavedAt('ayer', now), null)
  assert.equal(parseClientSavedAt(123, now), null)
  assert.equal(parseClientSavedAt('2026-12-08T15:00:00Z', now), null)
})

test('QR: no pisa la confirmación del docente ni un ingreso ya registrado', () => {
  assert.equal(debeRegistrarIngresoQr(null), true)
  assert.equal(debeRegistrarIngresoQr({ estado: 'ausente' }), true, 'ausente por cierre automático: el QR sí marca')
  assert.equal(debeRegistrarIngresoQr({ estado: 'presente', confirmadoPorDocente: true }), false)
  assert.equal(debeRegistrarIngresoQr({ estado: 'presente', horaIngreso: '2026-12-07T12:02:00Z' }), false, 'segundo escaneo')
  assert.equal(debeRegistrarIngresoQr({ estado: 'justificado' }), false)
})

test('resumen de la sesión se calcula con todas las asistencias del grupo', () => {
  const r = calcularResumenSesion([
    { estudianteUserId: 'a', estado: 'presente', confirmadoPorDocente: true },
    { estudianteUserId: 'b', estado: 'tardanza', confirmadoPorDocente: true },
    { estudianteUserId: 'c', estado: 'ausente', confirmadoPorDocente: true },
    { estudianteUserId: 'd', estado: 'justificado', confirmadoPorDocente: true },
    { estudianteUserId: 'x', estado: 'presente', confirmadoPorDocente: true },
  ], ['a', 'b', 'c', 'd'])
  assert.deepEqual(r, { totalEstudiantes: 4, presentes: 1, ausentes: 1, tardanzas: 1, justificados: 1, porcentajeConfirmado: 100 })
  assert.equal(calcularResumenSesion([], []).porcentajeConfirmado, 0)
})
