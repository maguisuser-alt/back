import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canReviewJustificacion, canSeeAlert, canSeeJustificacion, canViewStudent, createSessionQrToken, isTeacherOfGroup, isTeacherOfSession, lateMinutes, localDateTimeToMs,
  publicUser, signQrToken, verifyQrToken,
} from './security.ts'

const group = { docenteUserId: 'd1', docentes: [{ docenteUserId: 'd1' }, { docenteUserId: 'd2' }], estudianteUserIds: ['e1', 'e2'] }

test('docente principal y secundario cuentan como docentes del grupo', () => {
  assert.ok(isTeacherOfGroup(group, 'd1'))
  assert.ok(isTeacherOfGroup(group, 'd2'), 'secundario')
  assert.ok(!isTeacherOfGroup(group, 'd3'))
  assert.ok(isTeacherOfSession({ docenteUserId: 'd9' }, group, 'd2'))
  assert.ok(!isTeacherOfSession({ docenteUserId: 'd9' }, group, 'e1'))
})

test('quién puede ver la asistencia de un estudiante', () => {
  assert.ok(canViewStudent({ role: 'admin', userId: 'a' }, 'e1', []))
  assert.ok(canViewStudent({ role: 'estudiante', userId: 'e1' }, 'e1', [group]))
  assert.ok(!canViewStudent({ role: 'estudiante', userId: 'e1' }, 'e2', [group]), 'no la de un compañero')
  assert.ok(canViewStudent({ role: 'docente', userId: 'd2' }, 'e2', [group]))
  assert.ok(!canViewStudent({ role: 'docente', userId: 'd3' }, 'e2', [group]), 'docente de otro grupo')
})

test('publicUser quita biometría y credenciales', () => {
  const u = publicUser({ id: 'u', nombreCompleto: 'Ana', faceDescriptor: [1], faceProfile: {}, biometric: {}, passwordHash: 'x' })
  assert.deepEqual(Object.keys(u).sort(), ['id', 'nombreCompleto'])
})

test('QR firmado: válido, alterado, vencido o sin firma', () => {
  const now = new Date('2026-12-03T15:00:00Z')
  const t = signQrToken({ sessionId: 's1', companyId: 'c1', exp: '2026-12-03T15:30:00Z', nonce: 'n' }, 'k')
  assert.deepEqual(verifyQrToken(t, now, 'k'), { sessionId: 's1', companyId: 'c1' })
  assert.equal(verifyQrToken(t, now, 'otra-clave'), null)
  assert.equal(verifyQrToken(t, new Date('2026-12-03T16:00:00Z'), 'k'), null, 'vencido')
  const [, sig] = t.split('.')
  const forged = Buffer.from(JSON.stringify({ sessionId: 's2', companyId: 'c1', exp: '2026-12-03T15:30:00Z' })).toString('base64url')
  assert.equal(verifyQrToken(`${forged}.${sig}`, now, 'k'), null, 'payload cambiado')
  assert.equal(verifyQrToken(forged, now, 'k'), null, 'formato viejo sin firma')
})

test('tardanza con la hora de Bogotá, no la del servidor', () => {
  // 13:10 UTC = 08:10 en Bogotá; clase a las 08:00 con 5 min de tolerancia → 5 min tarde.
  assert.equal(lateMinutes('08:00', '2026-12-03T13:10:00Z', 5, 'America/Bogota'), 5)
  assert.equal(lateMinutes('08:00', '2026-12-03T12:55:00Z', 5, 'America/Bogota'), 0, 'llegó antes')
  assert.equal(lateMinutes('xx', '2026-12-03T13:10:00Z', 0), 0)
})

test('hora local de la clase a instante UTC', () => {
  assert.equal(new Date(localDateTimeToMs('2026-12-03', '08:00', 'America/Bogota')).toISOString(), '2026-12-03T13:00:00.000Z')
})

test('el token de createSessionQrToken (lo que codifica el QR) se verifica; alterado o vencido no', () => {
  const now = Date.parse('2026-12-07T12:00:00Z')
  const qr = createSessionQrToken('sess-1', 'c1', 2, now, 'k')
  assert.equal(qr.expiracion, '2026-12-07T12:02:00.000Z')
  assert.deepEqual(verifyQrToken(qr.token, new Date(now + 60_000), 'k'), { sessionId: 'sess-1', companyId: 'c1' })
  assert.equal(verifyQrToken(qr.token, new Date(now + 3 * 60_000), 'k'), null, 'a los 3 min ya venció')
  const [p, sig] = qr.token.split('.')
  const flipped = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')
  assert.equal(verifyQrToken(`${p}.${flipped}`, new Date(now), 'k'), null, 'firma alterada')
  assert.equal(verifyQrToken(qr.payload, new Date(now), 'k'), null, 'el payload JSON sin firma no sirve')
  assert.notEqual(createSessionQrToken('sess-1', 'c1', 2, now, 'k').token, qr.token, 'cada rotación cambia el token')
})

test('alertas: el docente ve las de sus alumnos y no las de otros grupos', () => {
  const otro = { docenteUserId: 'd3', estudianteUserIds: ['e9'] }
  const groups = [group, otro]
  const deE1 = { usuarioAfectadoId: 'e1', usuarioAfectadoRole: 'estudiante' }
  const deE9 = { usuarioAfectadoId: 'e9', usuarioAfectadoRole: 'estudiante' }
  assert.ok(canSeeAlert({ role: 'docente', userId: 'd2' }, deE1, groups), 'secundario del grupo')
  assert.ok(!canSeeAlert({ role: 'docente', userId: 'd2' }, deE9, groups), 'alumno de otro grupo')
  assert.ok(canSeeAlert({ role: 'docente', userId: 'd3' }, { usuarioAfectadoId: 'd3', usuarioAfectadoRole: 'docente' }, groups), 'la suya')
  assert.ok(!canSeeAlert({ role: 'docente', userId: 'd1' }, { usuarioAfectadoId: 'd3', usuarioAfectadoRole: 'docente' }, groups), 'la de otro docente')
  assert.ok(canSeeAlert({ role: 'supervisor', userId: 's' }, deE9, groups))
  assert.ok(!canSeeAlert({ role: 'estudiante', userId: 'e2' }, deE1, groups))
})

test('excusas: ver y revisar según el rol; nadie revisa las suyas', () => {
  const groups = [group]
  const deE1 = { solicitanteUserId: 'e1', solicitanteRole: 'estudiante' }
  const deD2 = { solicitanteUserId: 'd2', solicitanteRole: 'docente' }
  assert.ok(canSeeJustificacion({ role: 'docente', userId: 'd1' }, deE1, groups))
  assert.ok(!canSeeJustificacion({ role: 'docente', userId: 'd9' }, deE1, groups))
  assert.ok(!canSeeJustificacion({ role: 'docente', userId: 'd1' }, deD2, groups), 'la de otro docente no')
  assert.ok(canReviewJustificacion({ role: 'docente', userId: 'd2' }, deE1, groups))
  assert.ok(!canReviewJustificacion({ role: 'docente', userId: 'd2' }, deD2, groups), 'la suya no')
  assert.ok(canReviewJustificacion({ role: 'admin', userId: 'a' }, deD2, groups))
  assert.ok(!canReviewJustificacion({ role: 'estudiante', userId: 'e1' }, deE1, groups))
})
