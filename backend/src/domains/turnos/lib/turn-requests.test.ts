import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
const lib = await import('./turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('./turn-requests-repo.ts')
const { deriveRequestToken, hashRequestToken } = await import('./turn-request-token.ts')

// 2026-12-12 15:00 UTC = 10:00 en Bogotá
const NOW = Date.parse('2026-12-12T15:00:00.000Z')
const phone = (raw: string) => { const d = raw.replace(/\D/g, '').replace(/^0+/, ''); return d ? (d.startsWith('57') ? d : `57${d}`) : '' }

let repo: InstanceType<typeof MemoryTurnRequestRepo>
const workers: Record<string, { id: string; nombreCompleto: string; telefono?: string; correo?: string }> = {
  w1: { id: 'w1', nombreCompleto: 'Carlos Pérez', telefono: '3001234567', correo: 'carlos@ejemplo.com' },
  w2: { id: 'w2', nombreCompleto: 'Sin Canales', telefono: '', correo: 'x@y.local' },
  w3: { id: 'w3', nombreCompleto: 'Solo Correo', correo: 'solo@ejemplo.com' },
}
const ctx = (over: Partial<Parameters<typeof lib.createTurnRequests>[1]> = {}) => ({
  companyId: 'c1', timezone: 'America/Bogota', actor: { id: 'sup1', name: 'Ana Gómez' }, nowMs: NOW, whatsappEnabled: true,
  getWorker: async (id: string) => workers[id] ?? null, normalizePhone: phone, appPublicUrl: 'https://app.klock.co', ...over,
})
const input = (over: Partial<Parameters<typeof lib.createTurnRequests>[2]> = {}) => ({ turnIds: ['t1'], channels: ['whatsapp', 'correo'] as Array<'whatsapp' | 'correo' | 'enlace'>, resend: false, ...over })

function turn(over: Partial<Turn> = {}): Turn {
  return {
    id: 't1', companyId: 'c1', titulo: 'Bodega Norte', fecha: '2026-12-13', hora: '11:00', horaFin: '19:00', estado: 'asignado',
    creadoPorUserId: 'sup1', assignedToUserId: 'w1', assignedToUserName: 'Carlos Pérez', locationNombre: 'Bodega Norte',
    createdAt: '', updatedAt: '', ...over,
  } as Turn
}
beforeEach(() => { repo = new MemoryTurnRequestRepo(); repo.add(turn()) })

// ── canChangeTurnStatus (tabla de §5.3) ──
const T = (assigned?: string, checkIn = false) => ({ assignedToUserId: assigned, attendance: checkIn ? { checkIn: {} as never } : undefined })
test('canChangeTurnStatus: asignado confirma/rechaza lo suyo sin entrada', () => {
  const op = { id: 'w1', isManager: false }
  assert.deepEqual(lib.canChangeTurnStatus({ actor: op, turn: T('w1'), estado: 'confirmado' }), { ok: true, mode: 'assignee' })
  assert.deepEqual(lib.canChangeTurnStatus({ actor: op, turn: T('w1'), estado: 'rechazado' }), { ok: true, mode: 'assignee' })
})
test('canChangeTurnStatus: asignado con entrada marcada recibe FORBIDDEN_STATUS', () => {
  const op = { id: 'w1', isManager: false }
  const c = lib.canChangeTurnStatus({ actor: op, turn: T('w1', true), estado: 'confirmado' })
  assert.equal(c.ok === false && c.code, 'FORBIDDEN_STATUS')
  assert.match(c.ok === false ? c.message : '', /aprobación la hace tu supervisor/)
  const r = lib.canChangeTurnStatus({ actor: op, turn: T('w1', true), estado: 'rechazado' })
  assert.equal(r.ok === false && r.code, 'FORBIDDEN_STATUS')
})
test('canChangeTurnStatus: operativo con otro estado en su turno → FORBIDDEN_STATUS (antes se permitía)', () => {
  for (const estado of ['finalizado', 'en_proceso', 'pendiente', 'asignado', 'no_aprobado'] as const) {
    const d = lib.canChangeTurnStatus({ actor: { id: 'w1', isManager: false }, turn: T('w1'), estado })
    assert.equal(d.ok === false && d.code, 'FORBIDDEN_STATUS', estado)
    assert.equal(d.ok === false && d.status, 403)
  }
})
test('canChangeTurnStatus: operativo sobre turno ajeno → NOT_ASSIGNEE (cualquier estado)', () => {
  for (const estado of ['confirmado', 'rechazado', 'finalizado'] as const) {
    const d = lib.canChangeTurnStatus({ actor: { id: 'w1', isManager: false }, turn: T('w2'), estado })
    assert.equal(d.ok === false && d.code, 'NOT_ASSIGNEE', estado)
  }
  assert.equal((lib.canChangeTurnStatus({ actor: { id: 'w1', isManager: false }, turn: T(undefined), estado: 'confirmado' }) as { code?: string }).code, 'NOT_ASSIGNEE')
})
test('canChangeTurnStatus: gestor sobre turno ajeno (en nombre de / aprobación / otros)', () => {
  const mgr = { id: 'sup1', isManager: true }
  assert.deepEqual(lib.canChangeTurnStatus({ actor: mgr, turn: T('w1'), estado: 'confirmado' }), { ok: true, mode: 'manager_on_behalf' })
  assert.deepEqual(lib.canChangeTurnStatus({ actor: mgr, turn: T('w1'), estado: 'rechazado' }), { ok: true, mode: 'manager_on_behalf' })
  assert.deepEqual(lib.canChangeTurnStatus({ actor: mgr, turn: T('w1', true), estado: 'confirmado' }), { ok: true, mode: 'manager_approval' })
  assert.deepEqual(lib.canChangeTurnStatus({ actor: mgr, turn: T('w1'), estado: 'finalizado' }), { ok: true, mode: 'manager_other' })
})
test('canChangeTurnStatus: gestor asignado a su propio turno conserva sus poderes', () => {
  const mgr = { id: 'sup1', isManager: true }
  assert.equal(lib.canChangeTurnStatus({ actor: mgr, turn: T('sup1'), estado: 'finalizado' }).ok, true)
  assert.deepEqual(lib.canChangeTurnStatus({ actor: mgr, turn: T('sup1'), estado: 'confirmado' }), { ok: true, mode: 'assignee' })
})

test('canManageTurnRequests: admin, supervisor por rol o cargo, o edit/full en turnos', () => {
  assert.equal(lib.canManageTurnRequests({ role: 'admin' }), true)
  assert.equal(lib.canManageTurnRequests({ role: 'supervisor' }), true)
  assert.equal(lib.canManageTurnRequests({ role: 'operativo', cargo: 'Supervisor de bodega' }), true)
  assert.equal(lib.canManageTurnRequests({ role: 'operativo', cargo: 'Operario' }, { 'turnos-fijos': 'view' }), false)
  assert.equal(lib.canManageTurnRequests({ role: 'operativo', cargo: 'Operario' }, { 'turnos-fijos': 'edit' }), true)
  assert.equal(lib.canManageTurnRequests({ role: 'operativo', cargo: 'Operario' }, { 'turnos-rotativos': 'full' }), true)
  assert.equal(lib.canManageTurnRequests({ role: 'operativo' }), false)
})

// ── computeExpiry ──
const exp = (over: Partial<Parameters<typeof lib.computeExpiry>[0]> = {}) =>
  lib.computeExpiry({ fecha: '2026-12-13', hora: '11:00', timezone: 'America/Bogota', nowMs: NOW, ...over })
test('computeExpiry: por defecto inicio − 4 h en hora de Bogotá y recordatorio al 50 %', () => {
  const r = exp()
  assert.equal(r.ok, true)
  if (!r.ok) return
  // 11:00 Bogotá = 16:00Z; −4 h = 12:00Z
  assert.equal(r.startMs, Date.parse('2026-12-13T16:00:00.000Z'))
  assert.equal(r.expiresAt, '2026-12-13T12:00:00.000Z')
  // ventana = 21 h → recordatorio a las 10,5 h
  assert.equal(r.reminderAt, new Date(NOW + 10.5 * 3_600_000).toISOString())
})
test('computeExpiry: medianoche en Bogotá (00:30 local = 05:30Z)', () => {
  const r = exp({ fecha: '2026-12-13', hora: '00:30' })
  assert.equal(r.ok && r.startMs, Date.parse('2026-12-13T05:30:00.000Z'))
})
test('computeExpiry: bordes de 15 y 30 minutos', () => {
  // 10:10 Bogotá = 15:10Z → empieza en 10 min: demasiado pronto
  assert.deepEqual(exp({ fecha: '2026-12-12', hora: '10:10' }), { ok: false, code: 'TURN_TOO_SOON' })
  // justo 15 min → todavía TOO_SOON (debe ser > 15)
  assert.deepEqual(exp({ fecha: '2026-12-12', hora: '10:15' }), { ok: false, code: 'TURN_TOO_SOON' })
  // 16 min → válido; inicio − 4 h cae antes de now+30min → expira al inicio
  const near = exp({ fecha: '2026-12-12', hora: '10:16' })
  assert.equal(near.ok && near.expiresAt, '2026-12-12T15:16:00.000Z')
  assert.equal(near.ok && near.reminderAt, undefined) // ventana de 16 min < 2 h
  // inicio − límite justo en now+30min se mantiene
  const edge = exp({ fecha: '2026-12-12', hora: '14:30', confirmHoursLimit: 4 }) // inicio 19:30Z; −4h = 15:30Z = now+30
  assert.equal(edge.ok && edge.expiresAt, '2026-12-12T15:30:00.000Z')
})
test('computeExpiry: sin recordatorio si la ventana es menor de 2 h; expiresAt pedido se acota al inicio', () => {
  const short = exp({ fecha: '2026-12-12', hora: '11:30' }) // inicio 16:30Z; −4h pasado → expira al inicio (1,5 h)
  assert.equal(short.ok && short.reminderAt, undefined)
  const asked = exp({ requestedExpiresAt: '2030-01-01T00:00:00.000Z' })
  assert.equal(asked.ok && asked.expiresAt, '2026-12-13T16:00:00.000Z')
  const asked2 = exp({ requestedExpiresAt: '2026-12-13T09:00:00.000Z' })
  assert.equal(asked2.ok && asked2.expiresAt, '2026-12-13T09:00:00.000Z')
})

// ── createTurnRequests ──
test('crea la solicitud: estado enviada, canales pendiente, token con hash y sin token en el subdocumento', async () => {
  const { results, summary } = await lib.createTurnRequests(repo, ctx(), input())
  assert.deepEqual(summary, { created: 1, deduped: 0, failed: 0 })
  const r = results[0]
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.deduped, false)
  assert.equal(r.request.status, 'enviada')
  assert.equal(r.request.attempt, 1)
  assert.deepEqual(r.request.channels, { whatsapp: 'pendiente', correo: 'pendiente' })
  assert.equal(r.publicUrl, undefined) // no se pidió enlace
  const t = repo.get('t1')
  assert.equal(t.request?.waTo, '573001234567')
  assert.equal(t.request?.events.length, 1)
  assert.equal(t.estado, 'asignado')
  // nada secreto en el turno
  const dump = JSON.stringify(t)
  assert.ok(!dump.includes(deriveRequestToken(t.request!.id, 1)))
  assert.ok(repo.tokens.has(hashRequestToken(deriveRequestToken(t.request!.id, 1))))
})

test('repetir el mismo POST es idempotente (deduped) y no cambia nada', async () => {
  await lib.createTurnRequests(repo, ctx(), input())
  const before = repo.get('t1').request!
  const { results, summary } = await lib.createTurnRequests(repo, ctx({ nowMs: NOW + 60_000 }), input())
  assert.deepEqual(summary, { created: 0, deduped: 1, failed: 0 })
  assert.equal(results[0].ok && results[0].deduped, true)
  assert.deepEqual(repo.get('t1').request, before)
  assert.equal(repo.tokens.size, 1)
})

test('canal enlace: devuelve publicUrl con el token derivado y marca sharedManually', async () => {
  const { results } = await lib.createTurnRequests(repo, ctx(), input({ channels: ['enlace'] }))
  const r = results[0]
  assert.ok(r.ok && r.publicUrl)
  const t = repo.get('t1')
  assert.equal(r.ok && r.publicUrl, `https://app.klock.co/turno/${deriveRequestToken(t.request!.id, 1)}`)
  assert.deepEqual(t.request!.channels, { enlace: { sharedManually: true } })
  // dedupe devuelve el mismo enlace
  const again = (await lib.createTurnRequests(repo, ctx(), input({ channels: ['enlace'] }))).results[0]
  assert.equal(again.ok && again.publicUrl, r.ok && r.publicUrl)
})

test('canales omitidos y NO_CHANNEL', async () => {
  repo.add(turn({ id: 't2', assignedToUserId: 'w3' }))
  repo.add(turn({ id: 't3', assignedToUserId: 'w2' }))
  const { results, summary } = await lib.createTurnRequests(repo, ctx(), input({ turnIds: ['t2', 't3'] }))
  const r2 = results[0]
  assert.ok(r2.ok)
  assert.deepEqual(r2.ok && r2.request.channels, { whatsapp: 'omitido', correo: 'pendiente' })
  const r3 = results[1]
  assert.equal(!r3.ok && r3.error.code, 'NO_CHANNEL')
  assert.deepEqual(summary, { created: 1, deduped: 0, failed: 1 })
  assert.equal(repo.get('t3').request, undefined)
  // sin ENABLE_WHATSAPP_TURNOS el canal whatsapp queda omitido
  repo.add(turn({ id: 't4' }))
  const noWa = (await lib.createTurnRequests(repo, ctx({ whatsappEnabled: false }), input({ turnIds: ['t4'] }))).results[0]
  assert.deepEqual(noWa.ok && noWa.request.channels, { whatsapp: 'omitido', correo: 'pendiente' })
})

test('errores por turno: otra empresa, sin asignado, con entrada, muy pronto, confirmado, estado inválido', async () => {
  repo.add(turn({ id: 'x1', companyId: 'c2' }))
  repo.add(turn({ id: 'x2', assignedToUserId: undefined }))
  repo.add(turn({ id: 'x3', attendance: { checkIn: {} as never } }))
  repo.add(turn({ id: 'x4', fecha: '2026-12-12', hora: '10:10' }))
  repo.add(turn({ id: 'x5', estado: 'confirmado' }))
  repo.add(turn({ id: 'x6', estado: 'finalizado' }))
  const { results } = await lib.createTurnRequests(repo, ctx(), input({ turnIds: ['nope', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6'] }))
  const codes = results.map((r) => (r.ok ? 'OK' : r.error.code))
  assert.deepEqual(codes, ['TURN_NOT_FOUND', 'TURN_NOT_FOUND', 'NO_ASSIGNEE', 'TURN_STARTED', 'TURN_TOO_SOON', 'ALREADY_CONFIRMED', 'INVALID_STATE'])
  assert.equal(repo.tokens.size, 0)
  // con resend un turno confirmado sí admite solicitud
  const re = (await lib.createTurnRequests(repo, ctx(), input({ turnIds: ['x5'], resend: true }))).results[0]
  assert.equal(re.ok, true)
})

test('reenviar: nueva solicitud con attempt+1, token anterior revocado y eventos conservados', async () => {
  await lib.createTurnRequests(repo, ctx(), input())
  const first = repo.get('t1').request!
  const oldHash = hashRequestToken(deriveRequestToken(first.id, 1))
  const r = (await lib.createTurnRequests(repo, ctx({ nowMs: NOW + 120_000 }), input({ resend: true }))).results[0]
  assert.ok(r.ok && !r.deduped)
  const second = repo.get('t1').request!
  assert.notEqual(second.id, first.id)
  assert.equal(second.attempt, 2)
  assert.equal(repo.tokens.has(oldHash), false)
  assert.equal(repo.tokens.size, 1)
  assert.deepEqual(second.events.map((e) => e.type), ['enviada', 'reenviada'])
})

test('reenviar tras rechazo vuelve el turno a asignado; sin resend una respondida da ALREADY_RESPONDED', async () => {
  await lib.createTurnRequests(repo, ctx(), input())
  const rid = repo.get('t1').request!.id
  await lib.applyResponse(repo, { requestId: rid, decision: 'rechazar', via: 'app', reason: 'Tengo cita médica', byUserId: 'w1', nowMs: NOW + 1000, applyTurnEffects: true })
  assert.equal(repo.get('t1').estado, 'rechazado')
  const no = (await lib.createTurnRequests(repo, ctx(), input())).results[0]
  assert.equal(!no.ok && no.error.code, 'ALREADY_RESPONDED')
  const ok = (await lib.createTurnRequests(repo, ctx(), input({ resend: true }))).results[0]
  assert.ok(ok.ok)
  const t = repo.get('t1')
  assert.equal(t.estado, 'asignado')
  assert.equal(t.rejectionReason, undefined)
  assert.equal(t.request!.status, 'enviada')
})

test('una solicitud vencida o cancelada se reemplaza sin resend (attempt+1)', async () => {
  await lib.createTurnRequests(repo, ctx(), input())
  const r1 = repo.get('t1').request!
  await lib.expireRequest(repo, repo.get('t1'), Date.parse(r1.expiresAt) + 1)
  assert.equal(repo.get('t1').request!.status, 'vencida')
  const again = (await lib.createTurnRequests(repo, ctx({ nowMs: Date.parse(r1.expiresAt) - 3_600_000 }), input())).results[0]
  assert.ok(again.ok && !again.deduped)
  assert.equal(repo.get('t1').request!.attempt, 2)
})

// ── applyResponse: máquina de estados ──
async function sent() {
  await lib.createTurnRequests(repo, ctx(), input())
  return repo.get('t1').request!.id
}
const resp = (rid: string, over: Partial<Parameters<typeof lib.applyResponse>[1]> = {}) =>
  lib.applyResponse(repo, { requestId: rid, decision: 'aceptar', via: 'enlace', nowMs: NOW + 5000, applyTurnEffects: true, ...over })

test('enviada → aceptada (enlace): el turno pasa a confirmado', async () => {
  const rid = await sent()
  const r = await resp(rid)
  assert.ok(r.ok && !r.deduped && r.status === 'aceptada')
  const t = repo.get('t1')
  assert.equal(t.estado, 'confirmado')
  assert.equal(t.request!.status, 'aceptada')
  assert.equal(t.request!.respondedVia, 'enlace')
  assert.equal(t.request!.events.at(-1)!.type, 'aceptada')
  assert.equal(repo.tokens.size, 1) // se conserva hasta el TTL para poder mostrar "ya respondiste"

})

test('enviada → rechazada: estado rechazado, motivo y novedad de rechazo, aviso al supervisor pendiente', async () => {
  const rid = await sent()
  const r = await resp(rid, { decision: 'rechazar', via: 'whatsapp', reason: '  No puedo ese día  ' })
  assert.ok(r.ok && r.status === 'rechazada')
  const t = repo.get('t1')
  assert.equal(t.estado, 'rechazado')
  assert.equal(t.rejectionReason, 'No puedo ese día')
  assert.equal(t.novedades?.length, 1)
  assert.equal(t.novedades![0].tipo, 'rechazo')
  assert.equal(t.request!.reason, 'No puedo ese día')
  assert.deepEqual(t.request!.supervisorNotice, { status: 'pendiente', kind: 'rechazada' })
})

test('applyResponse es idempotente: misma decisión → deduped sin escribir; otra decisión por enlace → ALREADY_RESPONDED', async () => {
  const rid = await sent()
  await resp(rid)
  const snapshot = JSON.stringify(repo.get('t1'))
  const again = await resp(rid, { nowMs: NOW + 99_000 })
  assert.ok(again.ok && again.deduped)
  assert.equal(JSON.stringify(repo.get('t1')), snapshot)
  const other = await resp(rid, { decision: 'rechazar', reason: 'cambié de opinión' })
  assert.deepEqual(other, { ok: false, code: 'ALREADY_RESPONDED', status: 409 })
  assert.equal(repo.get('t1').estado, 'confirmado')
})

test('enlace/WhatsApp sobre vencida → EXPIRED; sobre cancelada → CANCELLED; inexistente → NOT_FOUND', async () => {
  const rid = await sent()
  const late = await resp(rid, { nowMs: Date.parse(repo.get('t1').request!.expiresAt) + 1 })
  assert.deepEqual(late, { ok: false, code: 'EXPIRED', status: 410 })
  assert.equal(repo.get('t1').estado, 'asignado')
  assert.deepEqual(await resp('treq_inexistente'), { ok: false, code: 'NOT_FOUND', status: 404 })
  repo.add(turn({ id: 't9' }))
  await lib.createTurnRequests(repo, ctx(), input({ turnIds: ['t9'] }))
  const rid9 = repo.get('t9').request!.id
  await lib.cancelRequest(repo, { turnId: 't9', companyId: 'c1', reason: 'manual', nowMs: NOW })
  assert.deepEqual(await resp(rid9, { via: 'whatsapp' }), { ok: false, code: 'CANCELLED', status: 410 })
})

test('vencida → aceptada/rechazada desde la app marca late=true', async () => {
  const rid = await sent()
  const after = Date.parse(repo.get('t1').request!.expiresAt) + 60_000
  await lib.expireRequest(repo, repo.get('t1'), after)
  assert.equal(repo.get('t1').request!.status, 'vencida')
  const r = await resp(rid, { via: 'app', byUserId: 'w1', nowMs: after + 1000, applyTurnEffects: false })
  assert.ok(r.ok && r.status === 'aceptada')
  const q = repo.get('t1').request!
  assert.equal(q.late, true)
  assert.equal(q.respondedVia, 'app')
  assert.equal(q.respondedByUserId, 'w1')
})

test('vencimiento perezoso: una enviada vencida aún guardada como enviada se responde desde la app con late', async () => {
  const rid = await sent()
  const after = Date.parse(repo.get('t1').request!.expiresAt) + 1000
  assert.equal(repo.get('t1').request!.status, 'enviada')
  const r = await resp(rid, { via: 'app', byUserId: 'w1', nowMs: after, applyTurnEffects: false, decision: 'rechazar', reason: 'ya no puedo' })
  assert.ok(r.ok)
  assert.equal(repo.get('t1').request!.late, true)
})

test('aceptada → rechazada solo desde la app (el trabajador cambia de opinión)', async () => {
  const rid = await sent()
  await resp(rid)
  const viaApp = await resp(rid, { via: 'app', byUserId: 'w1', decision: 'rechazar', reason: 'Surgió algo', applyTurnEffects: false })
  assert.ok(viaApp.ok && viaApp.status === 'rechazada')
  assert.equal(repo.get('t1').request!.status, 'rechazada')
  assert.equal(repo.get('t1').request!.reason, 'Surgió algo')
})

test('supervisor en nombre de: onBehalf, respondedByUserId y sin aviso al propio supervisor', async () => {
  const rid = await sent()
  const r = await resp(rid, { via: 'supervisor', byUserId: 'sup1', onBehalf: true, decision: 'rechazar', reason: 'Me avisó por teléfono', applyTurnEffects: false })
  assert.ok(r.ok)
  const q = repo.get('t1').request!
  assert.equal(q.onBehalf, true)
  assert.equal(q.respondedByUserId, 'sup1')
  assert.equal(q.supervisorNotice, undefined)
})

test('efectos en el turno: aceptar con entrada marcada o en_proceso no cambia estado; rechazar con entrada no lo toca', async () => {
  const rid = await sent()
  const t = repo.get('t1'); t.estado = 'en_proceso'; t.attendance = { checkIn: {} as never }; repo.turns.set('t1', t)
  const r = await resp(rid)
  assert.ok(r.ok)
  assert.equal(repo.get('t1').estado, 'en_proceso')
  assert.equal(repo.get('t1').request!.status, 'aceptada')
})

test('dos respuestas concurrentes: solo una escribe, la otra queda deduped o conflicto', async () => {
  const rid = await sent()
  const [a, b] = await Promise.all([resp(rid), resp(rid, { decision: 'rechazar', reason: 'xyz' })])
  const oks = [a, b].filter((x) => x.ok && !x.deduped)
  assert.equal(oks.length, 1)
  const status = repo.get('t1').request!.status
  assert.ok(status === 'aceptada' || status === 'rechazada')
})

// ── cancelar / vencer ──
test('cancelar: enviada → cancelada, borra tokens; repetir es idempotente; respondida → INVALID_STATE', async () => {
  const rid = await sent()
  const c = await lib.cancelRequest(repo, { turnId: 't1', companyId: 'c1', reason: 'manual', byUserId: 'sup1', nowMs: NOW })
  assert.ok(c.ok && c.changed)
  assert.equal(repo.get('t1').request!.status, 'cancelada')
  assert.equal(repo.get('t1').request!.cancelReason, 'manual')
  assert.equal(repo.tokens.size, 0)
  const again = await lib.cancelRequest(repo, { turnId: 't1', companyId: 'c1', reason: 'manual', nowMs: NOW })
  assert.ok(again.ok && !again.changed)
  // respondida no se cancela
  repo.add(turn({ id: 't5' }))
  await lib.createTurnRequests(repo, ctx(), input({ turnIds: ['t5'] }))
  await resp(repo.get('t5').request!.id)
  const bad = await lib.cancelRequest(repo, { turnId: 't5', companyId: 'c1', reason: 'manual', nowMs: NOW })
  assert.deepEqual(bad, { ok: false, code: 'INVALID_STATE', status: 409 })
  // otra empresa / sin solicitud
  assert.deepEqual(await lib.cancelRequest(repo, { turnId: 't1', companyId: 'c2', reason: 'manual', nowMs: NOW }), { ok: false, code: 'NOT_FOUND', status: 404 })
  void rid
})

test('cancelPendingRequestForTurn nunca falla y no toca solicitudes respondidas', async () => {
  await sent()
  await lib.cancelPendingRequestForTurn(repo, { turnId: 't1', companyId: 'c1', reason: 'reasignado', nowMs: NOW })
  assert.equal(repo.get('t1').request!.status, 'cancelada')
  assert.equal(repo.get('t1').request!.cancelReason, 'reasignado')
  await lib.cancelPendingRequestForTurn(repo, { turnId: 'no-existe', companyId: 'c1', reason: 'reasignado' })
})

test('reasignar o cambiar el horario también cancela una solicitud ya rechazada o aceptada; manual no', async () => {
  const rid = await sent()
  await resp(rid, { decision: 'rechazar', reason: 'No puedo asistir', via: 'whatsapp' })
  assert.equal(await lib.cancelPendingRequestForTurn(repo, { turnId: 't1', companyId: 'c1', reason: 'manual', nowMs: NOW }), null)
  assert.equal(repo.get('t1').request!.status, 'rechazada')
  const updated = await lib.cancelPendingRequestForTurn(repo, { turnId: 't1', companyId: 'c1', reason: 'reasignado', byUserId: 'sup1', nowMs: NOW })
  assert.equal(updated?.request?.status, 'cancelada')
  assert.equal(repo.get('t1').request!.cancelReason, 'reasignado')
  await lib.purgeRequestTokens(repo, repo.get('t1'))
})

test('vencer: solo enviadas con expiresAt cumplido; no cambia Turn.estado; avisa al supervisor una vez', async () => {
  const rid = await sent()
  const exp1 = Date.parse(repo.get('t1').request!.expiresAt)
  assert.equal(await lib.expireDueRequests(repo, exp1 - 1000), 0)
  assert.equal(await lib.expireDueRequests(repo, exp1 + 1000), 1)
  assert.equal(await lib.expireDueRequests(repo, exp1 + 2000), 0) // idempotente
  const t = repo.get('t1')
  assert.equal(t.request!.status, 'vencida')
  assert.equal(t.estado, 'asignado')
  assert.deepEqual(t.request!.supervisorNotice, { status: 'pendiente', kind: 'vencida' })
  assert.equal(t.request!.events.at(-1)!.type, 'vencida')
  assert.equal(repo.tokens.size, 1) // el enlace vencido seguirá respondiendo 410 hasta el TTL
  void rid
})

test('eventos: se conservan como máximo los 30 últimos', async () => {
  const rid = await sent()
  for (let i = 0; i < 40; i++) {
    await repo.cas({ requestId: rid }, { pushEvent: lib.makeEvent('recordatorio', new Date(NOW + i).toISOString()) })
  }
  assert.equal(repo.get('t1').request!.events.length, 30)
})

test('vista pública: sin canales internos y con vencimiento perezoso', async () => {
  await sent()
  const r = repo.get('t1').request!
  const v = lib.toPublicView(r, Date.parse(r.expiresAt) + 1)
  assert.equal(v.status, 'vencida')
  assert.deepEqual(v.channels, { whatsapp: 'pendiente', correo: 'pendiente' })
  assert.equal('waTo' in v, false)
  assert.equal('events' in v, false)
  const item = lib.toBoardItem(repo.get('t1'), Date.parse(r.expiresAt) + 1)!
  assert.equal(item.request.needsAttention, true)
  const fresh = lib.toBoardItem(repo.get('t1'), NOW)!
  assert.equal(fresh.request.needsAttention, false)
  assert.equal(lib.toBoardItem(turn({ id: 'z' }), NOW), null)
})
