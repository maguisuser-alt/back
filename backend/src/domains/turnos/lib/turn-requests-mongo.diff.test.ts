/**
 * Prueba diferencial: la misma secuencia de operaciones sobre MemoryTurnRequestRepo y mongoTurnRequestRepo
 * debe dar los mismos resultados. Se SALTA si no hay MONGODB_TEST_URI (npm test sin Mongo sigue verde).
 * Usa una base de pruebas propia (klock_diff_<pid>) que se elimina al terminar.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.ts'
import type { CasFilter, RequestPatch, TurnRequestRepo, TokenDoc } from './turn-requests-repo.ts'
import { MemoryTurnRequestRepo } from './turn-requests-repo.ts'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const DB = `klock_diff_${process.pid}`

let mongo: TurnRequestRepo
let mem: MemoryTurnRequestRepo
let core: typeof import('../../../core/mongo.ts')
let mdb: typeof import('./mongodb.ts')

const norm = (x: unknown) => JSON.parse(JSON.stringify(x ?? null))
const NOW = '2026-12-13T12:00:00.000Z'
const PAST = '2026-12-13T10:00:00.000Z'
const FUT = '2026-12-14T10:00:00.000Z'
const STALE = '2026-12-13T11:58:00.000Z'

function ev(n: number) { return { at: NOW, type: 'enviada', note: `e${n}` } as never }
function turn(id: string, over: Record<string, unknown> = {}): Turn {
  return { id, companyId: 'c1', titulo: id, fecha: '2026-12-13', hora: '11:00', estado: 'asignado', creadoPorUserId: 's', assignedToUserId: 'w1', createdAt: '', updatedAt: '', ...over } as Turn
}
function req(id: string, over: Record<string, unknown> = {}) {
  return { id, status: 'enviada', attempt: 1, sentAt: PAST, sentByUserId: 's', expiresAt: FUT, channels: { enlace: { sharedManually: false } }, events: [], ...over }
}
const seeds: Turn[] = [
  turn('t_plain'),
  turn('t_null_req', { request: null }),
  turn('t_sent', { request: req('treq_a', { waTo: '573001', waMessageId: 'wamid.A', reminderAt: PAST, channels: {
    whatsapp: { status: 'pendiente', attempts: 0, nextAttemptAt: PAST }, correo: { status: 'enviando', attempts: 1, claimedAt: PAST } }, events: Array.from({ length: 29 }, (_, i) => ev(i)) }) }),
  turn('t_due', { fecha: '2026-12-12', hora: '08:00', request: req('treq_b', { expiresAt: PAST, waTo: '573001', supervisorNotice: { status: 'enviando', claimedAt: PAST } }) }),
  turn('t_acc', { estado: 'confirmado', attendance: { checkIn: { at: PAST } }, request: req('treq_c', { status: 'aceptada', respondedAt: PAST, reminderSentAt: PAST, supervisorNotice: { status: 'pendiente' } }) }),
  turn('t_other_co', { companyId: 'c2', request: req('treq_d', { waTo: '573001', waMessageId: 'wamid.A' }) }),
  turn('t_loc', { locationId: 'L1', fecha: '2026-12-15', request: req('treq_e', { status: 'rechazada' }) }),
]

before(async () => {
  if (skip) return
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB
  core = await import('../../../core/mongo.ts')
  mdb = await import('./mongodb.ts')
  mongo = (await import('./turn-requests-mongo.ts')).mongoTurnRequestRepo
  mem = new MemoryTurnRequestRepo()
  await mdb.ensureTurnosIndexes()
  const col = await mdb.getTurnsCollection()
  for (const t of seeds) { mem.add(structuredClone(t)); await col.insertOne(structuredClone(t) as never) }
})
after(async () => {
  if (skip) return
  await (await core.getDb('turnos')).dropDatabase()
  await core.closeMongo()
})

async function both<T>(fn: (r: TurnRequestRepo) => Promise<T>, label: string) {
  const a = norm(await fn(mem)); const b = norm(await fn(mongo))
  assert.deepEqual(b, a, `difiere en: ${label}`)
  return a
}
const sortId = (xs: any[]) => [...(xs ?? [])].sort((x, y) => String(x.id).localeCompare(String(y.id)))

test('getTurn / getTurnByRequestId', { skip }, async () => {
  await both((r) => r.getTurn('t_plain'), 'getTurn plano')
  await both((r) => r.getTurn('t_sent', 'c1'), 'getTurn con empresa')
  await both((r) => r.getTurn('t_sent', 'c2'), 'getTurn otra empresa')
  await both((r) => r.getTurn('nope'), 'getTurn inexistente')
  await both((r) => r.getTurnByRequestId('treq_b'), 'por request id')
})

test('cas: cada tipo de filtro (coincide y no coincide)', { skip }, async () => {
  const cases: [string, CasFilter][] = [
    ['prevRequestId null sobre turno sin request', { turnId: 't_plain', prevRequestId: null }],
    ['prevRequestId null sobre request:null', { turnId: 't_null_req', prevRequestId: null }],
    ['prevRequestId null sobre turno con request', { turnId: 't_sent', prevRequestId: null }],
    ['prevRequestId string correcto', { turnId: 't_sent', prevRequestId: 'treq_a' }],
    ['prevRequestId string incorrecto', { turnId: 't_sent', prevRequestId: 'otro' }],
    ['requestId + companyId', { turnId: 't_sent', companyId: 'c1', requestId: 'treq_a' }],
    ['companyId equivocada', { turnId: 't_sent', companyId: 'c2' }],
    ['requestStatusIn si', { turnId: 't_sent', requestStatusIn: ['enviada', 'vencida'] }],
    ['requestStatusIn no', { turnId: 't_sent', requestStatusIn: ['aceptada'] }],
    ['requestStatusIn sobre turno sin request', { turnId: 't_plain', requestStatusIn: ['enviada'] }],
    ['estadoIn si', { turnId: 't_sent', estadoIn: ['asignado'] }],
    ['estadoIn no', { turnId: 't_sent', estadoIn: ['confirmado'] }],
    ['noCheckIn sin entrada', { turnId: 't_sent', noCheckIn: true }],
    ['noCheckIn con entrada', { turnId: 't_acc', noCheckIn: true }],
    ['expiredBefore vencida', { turnId: 't_due', expiredBefore: NOW }],
    ['expiredBefore vigente', { turnId: 't_sent', expiredBefore: NOW }],
    ['expiredBefore sin request', { turnId: 't_plain', expiredBefore: NOW }],
    ['channelClaimable pendiente', { turnId: 't_sent', channelClaimable: { name: 'whatsapp', nowIso: NOW, staleIso: STALE } }],
    ['channelClaimable enviando caducado', { turnId: 't_sent', channelClaimable: { name: 'correo', nowIso: NOW, staleIso: STALE } }],
    ['channelClaimable canal inexistente', { turnId: 't_sent', channelClaimable: { name: 'whatsapp' as const, nowIso: PAST.replace('10', '01'), staleIso: STALE } }],
    ['channelClaimable pendiente futuro', { turnId: 't_sent', channelClaimable: { name: 'whatsapp', nowIso: '2026-12-01T00:00:00.000Z', staleIso: STALE } }],
    ['channelStatusIs si', { turnId: 't_sent', channelStatusIs: { name: 'whatsapp', status: 'pendiente' } }],
    ['channelStatusIs no', { turnId: 't_sent', channelStatusIs: { name: 'whatsapp', status: 'enviado' } }],
    ['noticeClaimable enviando caducado', { turnId: 't_due', noticeClaimable: { staleIso: STALE } }],
    ['noticeClaimable pendiente', { turnId: 't_acc', noticeClaimable: { staleIso: STALE } }],
    ['noticeClaimable sin aviso', { turnId: 't_sent', noticeClaimable: { staleIso: STALE } }],
    ['reminderDue vencido', { turnId: 't_sent', reminderDue: { nowIso: NOW } }],
    ['reminderDue ya enviado', { turnId: 't_acc', reminderDue: { nowIso: NOW } }],
    ['reminderDue sin recordatorio', { turnId: 't_due', reminderDue: { nowIso: NOW } }],
  ]
  for (const [label, f] of cases) {
    // parche neutro: marca una nota para comprobar que se aplicó (o no) igual
    await both((r) => r.cas(f, { set: { 'request.cursor': label } as never }), `cas filtro: ${label}`)
  }
})

test('cas: parches (rutas con punto, request completo, unset, events con tope, novedades, null)', { skip }, async () => {
  await both((r) => r.cas({ turnId: 't_sent' }, { set: { 'request.channels.whatsapp.status': 'enviando', 'request.channels.whatsapp.claimedAt': NOW }, pushEvent: ev(100) }), 'rutas con punto + evento')
  await both((r) => r.cas({ turnId: 't_sent' }, { pushEvent: ev(101) }), 'evento 31 (tope)')
  await both((r) => r.cas({ turnId: 't_sent' }, { pushEvent: ev(102) }), 'evento 32 (tope)')
  await both((r) => r.cas({ turnId: 't_sent' }, { unset: ['request.reminderAt', 'request.channels.correo.claimedAt'] }), 'unset')
  await both((r) => r.cas({ turnId: 't_sent' }, { set: { 'request.reason': undefined as never, estado: 'confirmado' } }), 'set con undefined')
  await both((r) => r.cas({ turnId: 't_plain', prevRequestId: null }, { set: { request: req('treq_n', { events: [ev(1)] }) }, pushNovedad: { id: 'n1', tipo: 'rechazo', descripcion: 'x', reportadoPor: 's', createdAt: NOW } }), 'request completo + novedad')
  await both((r) => r.cas({ turnId: 't_null_req', prevRequestId: null }, { set: { request: req('treq_m') }, pushEvent: ev(1) }), 'request sobre null previo')
  await both((r) => r.cas({ turnId: 't_loc' }, { set: { 'request.texto': '$request.id', 'request.obj': { $x: 1 } as never } }), 'valores con $')
  await both((r) => r.cas({ turnId: 't_plain' }, { pushNovedad: { id: 'n2', tipo: 'ingreso', descripcion: 'y', reportadoPor: 's', createdAt: NOW } }), 'segunda novedad')
  await both((r) => r.cas({ turnId: 'nope' }, { set: { estado: 'x' as never } }), 'turno inexistente')
  await both((r) => r.getTurn('t_sent'), 'estado final t_sent')
  await both((r) => r.getTurn('t_plain'), 'estado final t_plain')
})

test('tokens: insert/find/markTokenUsed concurrente/revert/delete', { skip }, async () => {
  const doc = (h: string): TokenDoc => ({ tokenHash: h, turnId: 't_sent', requestId: 'treq_a', companyId: 'c1', expiresAt: new Date(FUT), createdAt: new Date(NOW) })
  await both((r) => r.insertToken(doc('h1')).then(() => 'ok'), 'insert h1')
  await both((r) => r.insertToken(doc('h2')).then(() => 'ok'), 'insert h2')
  await both((r) => r.insertToken(doc('h1')).then(() => 'dup?', () => 'dup'), 'insert duplicado')
  await both((r) => r.findToken('h1'), 'find')
  await both((r) => r.findToken('zz'), 'find inexistente')
  for (const r of [mem, mongo]) {
    const res = await Promise.all([1, 2, 3, 4].map(() => r.markTokenUsed('h1', 'aceptar', new Date(NOW))))
    assert.equal(res.filter(Boolean).length, 1, 'solo uno gana el token')
  }
  await both((r) => r.findToken('h1'), 'token usado')
  await both((r) => r.markTokenUsed('h1', 'rechazar', new Date(NOW)), 'segundo uso')
  await both((r) => r.revertTokenUsed('h1').then(() => r.findToken('h1')), 'revert')
  await both((r) => r.markTokenUsed('h1', 'rechazar', new Date(NOW)), 'reuso tras revert')
  await both((r) => r.deleteTokensByRequest('treq_a').then(() => [r.findToken('h1'), r.findToken('h2')]).then((p) => Promise.all(p)), 'delete por request')
})

test('consultas: findPendingByPhone, findByWaMessageId, listBoard, findDue, findJobCandidates', { skip }, async () => {
  // Estado conocido: devolvemos t_sent a una solicitud viva
  await both((r) => r.cas({ turnId: 't_sent' }, { set: { 'request.status': 'enviada', 'request.channels.whatsapp': { status: 'pendiente', attempts: 0, nextAttemptAt: PAST }, 'request.channels.correo': { status: 'pendiente', attempts: 0, nextAttemptAt: PAST }, 'request.reminderAt': PAST } }), 'preparar')
  await both((r) => r.findPendingByPhone(null, '573001').then(sortId), 'pendientes por teléfono (todas)')
  await both((r) => r.findPendingByPhone('c1', '573001').then(sortId), 'pendientes por teléfono c1')
  await both((r) => r.findPendingByPhone('c1', '999').then(sortId), 'pendientes teléfono sin match')
  await both((r) => r.findByWaMessageId('wamid.A', 'c1'), 'wamid c1')
  await both((r) => r.findByWaMessageId('wamid.A', 'c2'), 'wamid c2')
  await both((r) => r.findByWaMessageId('wamid.Z', null), 'wamid inexistente')
  for (const statuses of [['enviada'], ['vencida'], ['enviada', 'vencida', 'aceptada', 'rechazada'], ['rechazada']] as const) {
    const q = { companyId: 'c1', statuses: [...statuses], from: '2026-12-01', to: '2026-12-31', limit: 50, nowIso: NOW }
    await both((r) => r.listBoard(q), `tablero ${statuses.join(',')}`)
    await both((r) => r.listBoard({ ...q, locationId: 'L1' }), `tablero loc ${statuses.join(',')}`)
    await both((r) => r.listBoard({ ...q, limit: 1 }), `tablero limit ${statuses.join(',')}`)
  }
  await both((r) => r.listBoard({ companyId: 'c1', statuses: ['enviada'], from: '2026-12-14', to: '2026-12-31', limit: 10, nowIso: NOW }), 'tablero rango vacío')
  await both((r) => r.findDue(NOW, 10).then(sortId), 'findDue')
  await both((r) => r.findDue(NOW, 1).then((x) => x.length), 'findDue límite')
  for (const kind of ['whatsapp', 'correo', 'notice', 'reminder'] as const) {
    await both((r) => r.findJobCandidates(kind, NOW, STALE, 10).then(sortId), `candidatos ${kind}`)
  }
})
