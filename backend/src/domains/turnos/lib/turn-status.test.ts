import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
const { applyTurnStatusChange, syncRequestAfterStatus } = await import('./turn-status.ts')
const lib = await import('./turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('./turn-requests-repo.ts')

const NOW = Date.parse('2026-12-12T15:00:00.000Z')
let repo: InstanceType<typeof MemoryTurnRequestRepo>

const op = { id: 'w1', nombreCompleto: 'Carlos' }
const sup = { id: 'sup1', nombreCompleto: 'Ana' }

async function seed(over: Partial<Turn> = {}) {
  repo = new MemoryTurnRequestRepo()
  repo.add({
    id: 't1', companyId: 'c1', titulo: 'Bodega', fecha: '2026-12-13', hora: '11:00', estado: 'asignado', creadoPorUserId: 'sup1',
    assignedToUserId: 'w1', assignedToUserName: 'Carlos', createdAt: '', updatedAt: '', ...over,
  } as Turn)
  await lib.createTurnRequests(repo, {
    companyId: 'c1', actor: sup, nowMs: NOW, whatsappEnabled: true, normalizePhone: (r) => `57${r}`,
    getWorker: async () => ({ id: 'w1', nombreCompleto: 'Carlos', telefono: '3001234567', correo: 'c@ejemplo.com' }),
  }, { turnIds: ['t1'], channels: ['whatsapp', 'correo'], resend: false })
}
beforeEach(() => seed())

async function run(args: { actor: typeof op; isManager: boolean; estado: Turn['estado']; reason?: string; nowMs?: number }) {
  const turn = repo.get('t1')
  const change = applyTurnStatusChange({ turn, estado: args.estado, rejectionReason: args.reason, actor: args.actor, isManager: args.isManager, nowMs: args.nowMs ?? NOW + 1000 })
  if (!change.ok) return { change, turn, synced: null }
  repo.turns.set('t1', { ...turn, request: repo.get('t1').request }) // updateTurn no escribe request
  const synced = await syncRequestAfterStatus(repo, { turn, previousEstado: change.previousEstado, estado: args.estado, decision: change.decision, rejectionReason: args.reason, actor: args.actor, nowMs: args.nowMs ?? NOW + 1000 })
  return { change, turn: repo.get('t1'), synced }
}

test('el asignado confirma su turno: estado confirmado y solicitud aceptada vía app', async () => {
  const r = await run({ actor: op, isManager: false, estado: 'confirmado' })
  assert.ok(r.change.ok)
  assert.equal(r.turn.estado, 'confirmado')
  assert.equal(r.turn.request!.status, 'aceptada')
  assert.equal(r.turn.request!.respondedVia, 'app')
  assert.equal(r.turn.request!.onBehalf, undefined)
})

test('el asignado rechaza con motivo: solicitud rechazada, novedad y aviso pendiente', async () => {
  const r = await run({ actor: op, isManager: false, estado: 'rechazado', reason: 'Estoy enfermo' })
  assert.equal(r.turn.estado, 'rechazado')
  assert.equal(r.turn.novedades?.length, 1)
  assert.equal(r.turn.novedades![0].descripcion, 'Estoy enfermo')
  assert.equal(r.turn.request!.status, 'rechazada')
  assert.deepEqual(r.turn.request!.supervisorNotice, { status: 'pendiente', kind: 'rechazada' })
})

test('un operativo sobre turno ajeno recibe NOT_ASSIGNEE y nada cambia', async () => {
  const before = JSON.stringify(repo.get('t1'))
  const r = await run({ actor: { id: 'w2', nombreCompleto: 'Otro' }, isManager: false, estado: 'confirmado' })
  assert.ok(!r.change.ok)
  assert.equal(!r.change.ok && r.change.code, 'NOT_ASSIGNEE')
  assert.equal(JSON.stringify(repo.get('t1')), before)
})

test('el operativo con estado arbitrario en su turno recibe FORBIDDEN_STATUS', async () => {
  for (const estado of ['finalizado', 'en_proceso'] as const) {
    const r = await run({ actor: op, isManager: false, estado })
    assert.equal(!r.change.ok && r.change.code, 'FORBIDDEN_STATUS')
  }
  assert.equal(repo.get('t1').estado, 'asignado')
})

test('el supervisor confirma un turno ajeno sin entrada: queda en nombre de (onBehalf)', async () => {
  const r = await run({ actor: sup, isManager: true, estado: 'confirmado' })
  assert.ok(r.change.ok)
  assert.equal(r.turn.estado, 'confirmado') // igual que hoy
  const q = r.turn.request!
  assert.equal(q.status, 'aceptada')
  assert.equal(q.respondedVia, 'supervisor')
  assert.equal(q.onBehalf, true)
  assert.equal(q.respondedByUserId, 'sup1')
})

test('el supervisor rechaza en nombre de: no se avisa a sí mismo', async () => {
  const r = await run({ actor: sup, isManager: true, estado: 'rechazado', reason: 'Me avisó por teléfono' })
  assert.equal(r.turn.request!.status, 'rechazada')
  assert.equal(r.turn.request!.onBehalf, true)
  assert.equal(r.turn.request!.supervisorNotice, undefined)
})

test('aprobación del supervisor con entrada marcada: firma, en_proceso y la solicitud no se toca', async () => {
  await seed({ estado: 'confirmado', attendance: { checkIn: {} as never } })
  const before = JSON.stringify(repo.get('t1').request)
  const r = await run({ actor: sup, isManager: true, estado: 'confirmado' })
  assert.ok(r.change.ok)
  assert.equal(r.turn.estado, 'en_proceso')
  assert.equal(r.turn.confirmedByUserId, 'sup1')
  assert.ok(r.turn.confirmedAt)
  assert.equal(JSON.stringify(r.turn.request), before)
})

test('mismo estado (la tabla de gestión reenvía el estado al editar): no se escribe la solicitud', async () => {
  await seed({ estado: 'confirmado' })
  const before = JSON.stringify(repo.get('t1').request)
  const r = await run({ actor: sup, isManager: true, estado: 'confirmado' })
  assert.ok(r.change.ok)
  assert.equal(r.synced, null)
  assert.equal(JSON.stringify(r.turn.request), before)
})

test('turno sin solicitud (datos viejos): funciona igual que hoy', async () => {
  repo = new MemoryTurnRequestRepo()
  repo.add({ id: 't1', companyId: 'c1', titulo: 'x', fecha: '2026-12-13', hora: '11:00', estado: 'asignado', creadoPorUserId: 's', assignedToUserId: 'w1', createdAt: '', updatedAt: '' } as Turn)
  const r = await run({ actor: op, isManager: false, estado: 'confirmado' })
  assert.ok(r.change.ok)
  assert.equal(r.turn.estado, 'confirmado')
  assert.equal(r.turn.request, undefined)
  assert.equal(r.synced, null)
})

test('novedad opcional al confirmar se registra como ingreso', async () => {
  const turn = repo.get('t1')
  const c = applyTurnStatusChange({ turn, estado: 'confirmado', novedad: ' llego 10 min antes ', actor: op, isManager: false })
  assert.ok(c.ok)
  assert.equal(turn.novedades![0].tipo, 'ingreso')
  assert.equal(turn.novedades![0].descripcion, 'llego 10 min antes')
})

test('responder tarde desde la app (solicitud vencida): late=true y estado confirmado', async () => {
  const after = Date.parse(repo.get('t1').request!.expiresAt) + 3_600_000
  await lib.expireRequest(repo, repo.get('t1'), after)
  const r = await run({ actor: op, isManager: false, estado: 'confirmado', nowMs: after + 1000 })
  assert.equal(r.turn.request!.status, 'aceptada')
  assert.equal(r.turn.request!.late, true)
})
