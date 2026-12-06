import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AsistenciaEstado } from '../types.js'
import { contarAsistencia, restarDias, resumirPorAlumno, semaforo } from './attendance-summary.js'

const rep = (estado: AsistenciaEstado, n: number) => Array.from({ length: n }, () => ({ estado }))

test('sin datos → porcentajes null y semáforo sin_datos (no 0 %)', () => {
  const c = contarAsistencia([])
  assert.equal(c.totalSesiones, 0)
  assert.equal(c.porcentajeAsistencia, null)
  assert.equal(c.porcentajeInasistencia, null)
  assert.equal(semaforo(c.porcentajeInasistencia, 20), 'sin_datos')
})

test('umbrales exactos con máximo 20 %: 15 % es riesgo y 20 % es excedido', () => {
  assert.equal(semaforo(14.9, 20), 'ok')
  assert.equal(semaforo(15, 20), 'riesgo')
  assert.equal(semaforo(19.9, 20), 'riesgo')
  assert.equal(semaforo(20, 20), 'excedido')
  const c = contarAsistencia([...rep('presente', 16), ...rep('ausente', 4)])
  assert.equal(c.porcentajeInasistencia, 20)
})

test('justificado cuenta como asistencia; excusa_pendiente cuenta en el total pero no como asistencia', () => {
  const c = contarAsistencia([...rep('presente', 2), ...rep('justificado', 1), ...rep('excusa_pendiente', 1)])
  assert.equal(c.totalSesiones, 4)
  assert.equal(c.porcentajeAsistencia, 75)
  assert.equal(c.porcentajeAsistenciaEstricto, 50)
  assert.equal(c.excusasPendientes, 1)
})

test('alumno del grupo sin registros aparece (sin_datos, al final) y el peor % va primero', () => {
  const alumnos = [
    { userId: 'a', nombreCompleto: 'Ana', academicGroupIds: ['g'] },
    { userId: 'b', nombreCompleto: 'Beto', academicGroupIds: ['g'] },
    { userId: 'c', nombreCompleto: 'Caro', academicGroupIds: ['g'] },
  ]
  const atts = [
    ...rep('presente', 9).map((x) => ({ ...x, estudianteUserId: 'a' })), { estudianteUserId: 'a', estado: 'ausente' as const },
    ...rep('presente', 3).map((x) => ({ ...x, estudianteUserId: 'b' })), { estudianteUserId: 'b', estado: 'ausente' as const },
  ]
  const r = resumirPorAlumno(alumnos, atts, 20)
  assert.deepEqual(r.map((x) => x.userId), ['b', 'a', 'c'])
  assert.equal(r[0].semaforo, 'excedido')
  assert.equal(r[1].semaforo, 'ok')
  assert.equal(r[2].semaforo, 'sin_datos')
  assert.equal(r[2].porcentajeAsistencia, null)
})

test('restarDias cruza meses', () => {
  assert.equal(restarDias('2026-12-06', 30), '2026-11-06')
  assert.equal(restarDias('2026-03-01', 1), '2026-02-28')
})
