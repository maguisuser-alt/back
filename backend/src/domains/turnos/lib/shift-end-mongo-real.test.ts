/**
 * Fin de turno contra un Mongo real: plazo para confirmar al registrar, "no asistió" y cierre
 * automático a la hora de fin (también con los dos servidores a la vez), y la salida tras el
 * cierre solo en el punto de operación. Se SALTA sin MONGODB_TEST_URI. Usa una base propia.
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const DB_T = `klock_shiftend_${process.pid}_${Date.now()}`

let core: typeof import('../../../core/mongo.ts')
let signToken: typeof import('./auth.ts').signToken
let job: typeof import('../jobs/autoCloseShifts.ts')
let server: Server
let base = ''

before(async () => {
  if (skip) return
  process.env.JWT_SECRET = 'jwt-fin-turno-real'
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB_T
  core = await import('../../../core/mongo.ts')
  ;({ signToken } = await import('./auth.ts'))
  job = await import('../jobs/autoCloseShifts.ts')
  const { turnsRouter } = await import('../routes/turns.ts')
  const { attendanceRouter } = await import('../routes/attendance.ts')
  const app = express()
  app.use(express.json())
  app.use('/turnos/api/turns', turnsRouter)
  app.use('/turnos/api/attendance', attendanceRouter)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  if (skip) return
  await new Promise((r) => server.close(r))
  await (await core.getDb('turnos')).dropDatabase()
  await core.closeMongo()
})

const tok = (userId: string, role: string) => signToken({ userId, companyId: 'c1', role } as never)
const api = (path: string, method: string, body: unknown, t: string) =>
  fetch(`${base}/turnos/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(body) })

// Bogotá es UTC-5 sin horario de verano.
const bog = (ms: number) => { const iso = new Date(ms - 5 * 3_600_000).toISOString(); return { fecha: iso.slice(0, 10), hora: iso.slice(11, 16) } }
const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000
const LOC = { lat: 6.2442, lng: -75.5812 }
const checkIn = (ms: number) => ({ action: 'entrada', markedAt: new Date(ms).toISOString(), method: 'pin', credentialId: 'none', locationCheck: { latitude: LOC.lat, longitude: LOC.lng, distanceMeters: 5, allowedRadiusMeters: 100, withinRange: true, locationId: 'l1', verifiedAt: new Date(ms).toISOString() } })

function turnDoc(id: string, startMs: number, endMs: number, over: Record<string, unknown> = {}) {
  const s = bog(startMs); const e = bog(endMs)
  return { id, companyId: 'c1', titulo: 'Bodega', fecha: s.fecha, hora: s.hora, horaFin: e.hora, estado: 'asignado', creadoPorUserId: 'admin1', assignedToUserId: 'w1', assignedToUserName: 'Carlos', locationId: 'l1', locationNombre: 'Bodega', createdAt: '', updatedAt: '', ...over }
}

beforeEach(async () => {
  if (skip) return
  const db = await core.getDb('turnos')
  await Promise.all(['companies', 'users', 'locations', 'turns', 'horasTurno', 'positions'].map((c) => db.collection(c).deleteMany({})))
  await db.collection('companies').insertOne({ id: 'c1', nombre: 'L', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ['dashboard', 'turnos-fijos'], settings: { timezone: 'America/Bogota' } } as never)
  await db.collection('users').insertMany([
    { id: 'admin1', companyId: 'c1', role: 'admin', nombreCompleto: 'Ana', activa: true },
    { id: 'w1', companyId: 'c1', role: 'operativo', nombreCompleto: 'Carlos', cargo: 'Auxiliar', activa: true },
  ] as never)
  await db.collection('locations').insertOne({ id: 'l1', companyId: 'c1', nombre: 'Bodega', latitud: String(LOC.lat), longitud: String(LOC.lng), radioTolerancia: '100', createdAt: '' } as never)
})

test('registrar: el plazo en minutos se guarda y la hora límite usa la zona de la empresa', { skip }, async () => {
  const start = minute(Date.now() + 2 * 86_400_000)
  const s = bog(start); const e = bog(start + 8 * 3_600_000)
  const r = await api('/turns', 'POST', { titulo: 'Bodega', fecha: s.fecha, hora: s.hora, horaFin: e.hora, assignedToUserId: 'w1', locationId: 'l1', confirmMinutesBefore: 30 }, tok('admin1', 'admin'))
  assert.equal(r.status, 201)
  const t = (await r.json()) as any
  assert.equal(t.confirmMinutesBefore, 30)
  assert.equal(t.confirmedDeadline, new Date(start - 30 * 60_000).toISOString())
  const bad = await api('/turns', 'POST', { titulo: 'Bodega', fecha: s.fecha, hora: s.hora, assignedToUserId: 'w1', locationId: 'l1', confirmMinutesBefore: 5 }, tok('admin1', 'admin'))
  assert.equal(bad.status, 400)
})

test('el trabajador no confirma después del plazo; antes sí', { skip }, async () => {
  const db = await core.getDb('turnos')
  const start = minute(Date.now() + 20 * 60_000)
  await db.collection('turns').insertMany([
    turnDoc('tarde', start, start + 8 * 3_600_000, { confirmMinutesBefore: 30, confirmedDeadline: new Date(start - 30 * 60_000).toISOString() }),
    turnDoc('atiempo', start + 86_400_000, start + 86_400_000 + 3_600_000, { confirmMinutesBefore: 30, confirmedDeadline: new Date(start + 86_400_000 - 30 * 60_000).toISOString() }),
  ] as never)
  const late = await api('/turns/tarde/status', 'PATCH', { estado: 'confirmado' }, tok('w1', 'operativo'))
  assert.equal(late.status, 409)
  assert.equal(((await late.json()) as any).code, 'CONFIRM_WINDOW_CLOSED')
  const ok = await api('/turns/atiempo/status', 'PATCH', { estado: 'confirmado' }, tok('w1', 'operativo'))
  assert.equal(ok.status, 200)
})

test('a la hora de fin: no asistió, cierre automático una sola vez con dos servidores, y nada en lo viejo o en curso', { skip }, async () => {
  const db = await core.getDb('turnos')
  const now = Date.now()
  const end = minute(now - 10 * 60_000)
  const start = end - 8 * 3_600_000
  await db.collection('turns').insertMany([
    turnDoc('sinConfirmar', start, end),
    turnDoc('sinEntrada', start, end, { estado: 'confirmado' }),
    turnDoc('abierto', start, end, { estado: 'en_proceso', confirmedAt: new Date(start).toISOString(), attendance: { checkIn: checkIn(start) } }),
    turnDoc('viejo', start - 10 * 86_400_000, end - 10 * 86_400_000),
    turnDoc('enCurso', start, minute(now + 3_600_000)),
  ] as never)

  await Promise.all([job.runAutoCloseShifts(), job.runAutoCloseShifts()])

  const by = async (id: string) => (await db.collection('turns').findOne({ id })) as any
  assert.equal((await by('sinConfirmar')).estado, 'no_asistio')
  assert.equal((await by('sinConfirmar')).noShowReason, 'sin_confirmar')
  assert.equal((await by('sinEntrada')).estado, 'no_asistio')
  assert.equal((await by('sinEntrada')).noShowReason, 'sin_entrada')
  assert.equal((await by('viejo')).estado, 'asignado')
  assert.equal((await by('enCurso')).estado, 'asignado')

  const ab = await by('abierto')
  assert.equal(ab.estado, 'finalizado')
  assert.equal(ab.attendance.checkOut.method, 'auto')
  assert.equal(ab.attendance.checkOut.markedAt, new Date(end).toISOString())
  assert.equal(ab.attendance.lateExitUntil, new Date(end + 120 * 60_000).toISOString())
  assert.equal(await db.collection('horasTurno').countDocuments({ turnId: 'abierto' }), 1)

  // Entrada en un turno "no asistió": no
  const e = await api('/attendance/mark', 'POST', { turnId: 'sinConfirmar', action: 'entrada', latitude: LOC.lat, longitude: LOC.lng }, tok('w1', 'operativo'))
  assert.equal(e.status, 409)
  assert.equal(((await e.json()) as any).code, 'TURN_ENDED')

  // Salida tras el cierre: fuera del punto no; en el punto sí, y reemplaza la automática y sus horas
  const far = await api('/attendance/mark', 'POST', { turnId: 'abierto', action: 'salida', latitude: LOC.lat + 0.05, longitude: LOC.lng }, tok('w1', 'operativo'))
  assert.equal(far.status, 403)
  assert.equal(((await far.json()) as any).code, 'OUT_OF_LOCATION')
  const near = await api('/attendance/mark', 'POST', { turnId: 'abierto', action: 'salida', latitude: LOC.lat, longitude: LOC.lng }, tok('w1', 'operativo'))
  assert.equal(near.status, 200)
  const after = await by('abierto')
  assert.equal(after.attendance.checkOut.method, 'pin')
  assert.equal(after.attendance.lateExitUntil, undefined)
  assert.ok(after.attendance.autoClosedAt)
  assert.equal(after.estado, 'finalizado')
  const horas = await db.collection('horasTurno').find({ turnId: 'abierto' }).toArray()
  assert.equal(horas.length, 1)
  assert.equal((horas[0] as any).metodoSalida, 'pin')

  // Ya no hay ventana: otra salida tardía no reescribe nada
  await db.collection('turns').updateOne({ id: 'abierto' }, { $set: { 'attendance.checkOut.method': 'auto', 'attendance.lateExitUntil': new Date(now - 60_000).toISOString() } })
  const closed = await api('/attendance/mark', 'POST', { turnId: 'abierto', action: 'salida', latitude: LOC.lat, longitude: LOC.lng }, tok('w1', 'operativo'))
  assert.equal(closed.status, 409)
  assert.equal(((await closed.json()) as any).code, 'LATE_EXIT_CLOSED')
})

test('salida guardada sin conexión durante el turno: se acepta tras el cierre aunque no esté en el punto', { skip }, async () => {
  const db = await core.getDb('turnos')
  const end = minute(Date.now() - 10 * 60_000)
  const start = end - 8 * 3_600_000
  await db.collection('turns').insertOne(turnDoc('offline', start, end, { estado: 'en_proceso', confirmedAt: new Date(start).toISOString(), attendance: { checkIn: checkIn(start) } }) as never)
  await job.runAutoCloseShifts()
  const r = await api('/attendance/mark', 'POST', { turnId: 'offline', action: 'salida', latitude: LOC.lat + 0.05, longitude: LOC.lng, offlineQueued: true, clientMarkedAt: new Date(end - 30 * 60_000).toISOString() }, tok('w1', 'operativo'))
  assert.equal(r.status, 200)
  const t = (await db.collection('turns').findOne({ id: 'offline' })) as any
  assert.equal(t.attendance.checkOut.markedAt, new Date(end - 30 * 60_000).toISOString())
  assert.equal(t.attendance.checkOut.method, 'pin')
})
