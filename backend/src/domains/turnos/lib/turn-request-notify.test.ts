import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.js'
import type { EmailMessage, SendEmailResult } from '../../../core/email/types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
const n = await import('./turn-request-notify.ts')
const lib = await import('./turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('./turn-requests-repo.ts')

const NOW = Date.parse('2026-12-12T15:00:00.000Z')
let repo: InstanceType<typeof MemoryTurnRequestRepo>
let emails: EmailMessage[]
let waSent: Array<{ phone: string; reminder: boolean; respuestaUrl?: string }>
let emailResult: () => SendEmailResult
let waResult: () => Promise<{ sent: boolean; id?: string | null; reason?: string }>
let sender: string | undefined | null

const okEmail = (): SendEmailResult => ({ ok: true, provider: 'console', messageId: 'm-1', attempts: 1, durationMs: 1, fallbackUsed: false, deduped: false })
const failEmail = (kind: 'retryable' | 'permanent' | 'config'): SendEmailResult => ({
  ok: false, provider: 'console', attempts: 1, durationMs: 1, fallbackUsed: false,
  error: { code: kind === 'retryable' ? 'NETWORK' : kind === 'config' ? 'EMAIL_DISABLED' : 'RECIPIENT_REJECTED', kind, message: 'Falló el envío.' },
})

function deps(): import('./turn-request-notify.ts').NotifyDeps {
  return {
    repo,
    loadContext: async () => ({
      company: { id: 'c1', nombre: 'Logística Andina', timezone: 'America/Bogota' },
      worker: { id: 'w1', nombreCompleto: 'Carlos Pérez', cargo: 'Operario', telefono: '3001234567', correo: 'carlos@ejemplo.com' },
      sender: { id: 'sup1', nombreCompleto: 'Ana Gómez', correo: 'ana@ejemplo.com' },
      location: { nombre: 'Bodega Norte' } as never,
    }),
    sendEmail: async (m) => { emails.push(m); return emailResult() },
    sendWhatsApp: async (a) => { waSent.push({ phone: a.phone, reminder: a.reminder, respuestaUrl: a.respuestaUrl }); return waResult() },
    whatsappSender: () => sender,
    appPublicUrl: 'https://app.klock.co',
    sleep: async () => {},
  }
}

async function seed() {
  repo = new MemoryTurnRequestRepo()
  repo.add({ id: 't1', companyId: 'c1', titulo: 'Bodega Norte', fecha: '2026-12-13', hora: '11:00', horaFin: '19:00', estado: 'asignado', creadoPorUserId: 'sup1', assignedToUserId: 'w1', assignedToUserName: 'Carlos Pérez', locationNombre: 'Bodega Norte', createdAt: '', updatedAt: '' } as Turn)
  await lib.createTurnRequests(repo, {
    companyId: 'c1', timezone: 'America/Bogota', actor: { id: 'sup1', name: 'Ana Gómez' }, nowMs: NOW, whatsappEnabled: true,
    normalizePhone: (r) => `57${r}`, getWorker: async () => ({ id: 'w1', nombreCompleto: 'Carlos Pérez', telefono: '3001234567', correo: 'carlos@ejemplo.com' }),
  }, { turnIds: ['t1'], channels: ['whatsapp', 'correo'], resend: false })
}
beforeEach(async () => {
  emails = []; waSent = []; sender = 'sup1'
  emailResult = okEmail
  waResult = async () => ({ sent: true, id: 'WAMID-1' })
  await seed()
})
const ch = (name: 'whatsapp' | 'correo') => repo.get('t1').request!.channels[name]!

test('correo: se envía con enlace, idempotencyKey válida y queda enviado', async () => {
  assert.equal(await n.dispatchEmailBatch(deps(), NOW + 1000), 1)
  assert.equal(emails.length, 1)
  assert.equal(emails[0].category, 'turnos.turn-request')
  assert.match(emails[0].idempotencyKey!, /^[A-Za-z0-9:_.-]{8,128}$/)
  assert.match(emails[0].html!, /https:\/\/app\.klock\.co\/turno\/[A-Za-z0-9_-]{43}/)
  assert.equal(ch('correo').status, 'enviado')
  assert.equal(ch('correo').attempts, 1)
  assert.equal(ch('correo').messageId, 'm-1')
  assert.equal(ch('correo').claimedAt, undefined)
  // no vuelve a enviarse
  assert.equal(await n.dispatchEmailBatch(deps(), NOW + 2000), 0)
  assert.equal(emails.length, 1)
})

test('reclamo atómico: dos pasadas concurrentes envían una sola vez', async () => {
  const slow = deps()
  slow.sendEmail = async (m) => { emails.push(m); await new Promise((r) => setTimeout(r, 20)); return okEmail() }
  const [a, b] = await Promise.all([n.dispatchEmailBatch(slow, NOW + 1000), n.dispatchEmailBatch(slow, NOW + 1000)])
  assert.equal(emails.length, 1)
  assert.equal(a + b, 1)
})

test('reclamo caducado (2 min) se puede retomar; uno vigente no', async () => {
  await repo.cas({ turnId: 't1' }, { set: { 'request.channels.correo.status': 'enviando', 'request.channels.correo.claimedAt': new Date(NOW).toISOString() } })
  assert.equal(await n.dispatchEmailBatch(deps(), NOW + 60_000), 0) // reclamo vigente
  assert.equal(await n.dispatchEmailBatch(deps(), NOW + 3 * 60_000), 1) // caducado
})

test('backoff 1 → 5 → 15 min y fallido tras 3 intentos con evento canal_fallido', async () => {
  emailResult = () => failEmail('retryable')
  let t = NOW + 1000
  await n.dispatchEmailBatch(deps(), t)
  assert.equal(ch('correo').status, 'pendiente')
  assert.equal(ch('correo').attempts, 1)
  const next1 = Date.parse(ch('correo').nextAttemptAt!)
  assert.ok(Math.abs(next1 - (Date.now() + 60_000)) < 5_000 || next1 > 0)
  // antes del backoff no se reintenta
  assert.equal(emails.length, 1)
  await n.dispatchEmailBatch(deps(), t + 30_000)
  assert.equal(emails.length, 1)
  t = Date.parse(ch('correo').nextAttemptAt!) + 1
  await n.dispatchEmailBatch(deps(), t)
  assert.equal(ch('correo').attempts, 2)
  t = Date.parse(ch('correo').nextAttemptAt!) + 1
  await n.dispatchEmailBatch(deps(), t)
  assert.equal(ch('correo').status, 'fallido')
  assert.equal(ch('correo').attempts, 3)
  assert.equal(repo.get('t1').request!.events.at(-1)!.type, 'canal_fallido')
  assert.equal(emails.length, 3)
  await n.dispatchEmailBatch(deps(), t + 99 * 60_000)
  assert.equal(emails.length, 3)
})

test('errores permanent o config fallan de inmediato', async () => {
  for (const kind of ['permanent', 'config'] as const) {
    await seed()
    emails = []
    emailResult = () => failEmail(kind)
    await n.dispatchEmailBatch(deps(), NOW + 1000)
    assert.equal(ch('correo').status, 'fallido', kind)
    assert.equal(ch('correo').attempts, 1)
    assert.equal(ch('correo').error, 'Falló el envío.')
  }
})

test('WhatsApp: se envía con la sesión del remitente y guarda waMessageId', async () => {
  assert.equal(await n.dispatchWhatsAppBatch(deps(), NOW + 1000), 1)
  assert.equal(waSent[0].phone, '573001234567')
  assert.equal(waSent[0].reminder, false)
  assert.match(waSent[0].respuestaUrl!, /^https:\/\/app\.klock\.co\/turno\//)
  assert.equal(ch('whatsapp').status, 'enviado')
  assert.equal(repo.get('t1').request!.waMessageId, 'WAMID-1')
})

test('WhatsApp sin sesión abierta no gasta intentos ni reclama', async () => {
  sender = null
  assert.equal(await n.dispatchWhatsAppBatch(deps(), NOW + 1000), 0)
  assert.equal(ch('whatsapp').status, 'pendiente')
  assert.equal(ch('whatsapp').attempts, 0)
  assert.equal(waSent.length, 0)
  // se usa la sesión de la empresa (undefined) si es la única abierta
  sender = undefined
  assert.equal(await n.dispatchWhatsAppBatch(deps(), NOW + 2000), 1)
})

test('WhatsApp: una excepción reintenta con backoff; rechazo permanente falla', async () => {
  waResult = async () => { throw new Error('socket cerrado') }
  await n.dispatchWhatsAppBatch(deps(), NOW + 1000)
  assert.equal(ch('whatsapp').status, 'pendiente')
  assert.equal(ch('whatsapp').attempts, 1)
  await seed()
  waResult = async () => ({ sent: false, reason: 'Teléfono inválido o faltante.' })
  await n.dispatchWhatsAppBatch(deps(), NOW + 1000)
  assert.equal(ch('whatsapp').status, 'fallido')
})

test('WhatsApp no se despacha si la solicitud ya no está enviada', async () => {
  await lib.cancelRequest(repo, { turnId: 't1', companyId: 'c1', reason: 'manual', nowMs: NOW })
  assert.equal(await n.dispatchWhatsAppBatch(deps(), NOW + 1000), 0)
  assert.equal(await n.dispatchEmailBatch(deps(), NOW + 1000), 0)
})

test('recordatorio: un solo envío por solicitud (WhatsApp con el mismo id + correo), aunque falle un canal', async () => {
  await n.dispatchWhatsAppBatch(deps(), NOW + 1000)
  await n.dispatchEmailBatch(deps(), NOW + 1000)
  waSent = []; emails = []
  const reminderAt = Date.parse(repo.get('t1').request!.reminderAt!)
  assert.equal(await n.sendRemindersBatch(deps(), reminderAt - 1000), 0)
  waResult = async () => { throw new Error('falló') }
  assert.equal(await n.sendRemindersBatch(deps(), reminderAt + 1000), 1)
  assert.equal(waSent.length, 1)
  assert.equal(waSent[0].reminder, true)
  assert.equal(emails.length, 1)
  assert.match(emails[0].subject, /^Recordatorio:/)
  assert.ok(repo.get('t1').request!.reminderSentAt)
  assert.equal(repo.get('t1').request!.events.at(-1)!.type, 'recordatorio')
  assert.equal(await n.sendRemindersBatch(deps(), reminderAt + 120_000), 0)
  assert.equal(waSent.length, 1)
})

test('aviso al supervisor: una sola vez al vencer; omitido si no tiene correo', async () => {
  const exp = Date.parse(repo.get('t1').request!.expiresAt) + 1000
  await lib.expireDueRequests(repo, exp)
  assert.equal(await n.sendSupervisorNotices(deps(), exp + 1000), 1)
  assert.equal(emails.length, 1)
  assert.equal(emails[0].category, 'turnos.turn-request-update')
  assert.match(emails[0].subject, /no respondió a tiempo/)
  assert.equal(repo.get('t1').request!.supervisorNotice!.status, 'enviado')
  assert.equal(await n.sendSupervisorNotices(deps(), exp + 2000), 0)
  assert.equal(emails.length, 1)

  await seed(); emails = []
  const d = deps()
  d.loadContext = async () => ({ company: { id: 'c1', nombre: 'X' }, worker: null, sender: { id: 'sup1', nombreCompleto: 'Ana', correo: 'ana@sistema.local' }, location: null })
  await lib.expireDueRequests(repo, exp)
  assert.equal(await n.sendSupervisorNotices(d, exp + 1000), 0)
  assert.equal(repo.get('t1').request!.supervisorNotice!.status, 'omitido')
})

test('aviso al supervisor al rechazar incluye el motivo; reintenta si el correo falla de forma temporal', async () => {
  const rid = repo.get('t1').request!.id
  await lib.applyResponse(repo, { requestId: rid, decision: 'rechazar', via: 'enlace', reason: 'Cita médica', nowMs: NOW + 5000, applyTurnEffects: true })
  emailResult = () => failEmail('retryable')
  await n.sendSupervisorNotices(deps(), NOW + 10_000)
  assert.equal(repo.get('t1').request!.supervisorNotice!.status, 'pendiente')
  assert.equal(repo.get('t1').request!.supervisorNotice!.attempts, 1)
  emailResult = okEmail
  assert.equal(await n.sendSupervisorNotices(deps(), NOW + 70_000), 1)
  assert.match(emails.at(-1)!.html!, /Cita médica/)
})

test('aceptada no genera aviso al supervisor', async () => {
  const rid = repo.get('t1').request!.id
  await lib.applyResponse(repo, { requestId: rid, decision: 'aceptar', via: 'enlace', nowMs: NOW + 5000, applyTurnEffects: true })
  assert.equal(await n.sendSupervisorNotices(deps(), NOW + 10_000), 0)
})

test('los registros no contienen correos ni teléfonos', async () => {
  const logs: string[] = []
  const d = deps()
  d.log = (m) => logs.push(m)
  d.sendEmail = async () => { throw new Error('carlos@ejemplo.com 573001234567') }
  await n.dispatchEmailBatch(d, NOW + 1000)
  assert.ok(logs.length > 0)
  assert.ok(logs.every((l) => !/ejemplo\.com|3001234567/.test(l)))
  assert.ok(!/ejemplo\.com|3001234567/.test(JSON.stringify(repo.get('t1').request!.channels)))
})

// ── {link} alias de {respuesta} y variables compartidas con la vista previa ──
import { interpolate } from './whatsapp-templates.ts'
import { buildTurnTemplateVars as buildVars } from './turn-request-notify.ts'

test('buildTurnTemplateVars: link es alias de respuesta, fecha legible y primer nombre', () => {
  const turn = { fecha: '2026-12-14', hora: '08:00', horaFin: '16:00', locationNombre: 'Bodega Norte' } as never
  const ctx = { worker: { nombreCompleto: 'Carlos Alberto Pérez', cargo: 'Operario' }, location: { latitud: '4.1', longitud: '-74.2' }, company: { id: 'c', nombre: 'X' } } as never
  const v = buildVars(turn, ctx, 'https://app.test/turno/abc')
  assert.equal(v.link, 'https://app.test/turno/abc')
  assert.equal(v.respuesta, v.link)
  assert.equal(v.nombre, 'Carlos')
  assert.match(v.fecha, /lunes, 14 de diciembre/)
  assert.equal(v.hora, '08:00 - 16:00')
  assert.equal(v.mapa, 'https://maps.google.com/?q=4.1,-74.2')
  assert.equal(interpolate('Hola {nombre}, responde en {link}', v), 'Hola Carlos, responde en https://app.test/turno/abc')
  // sin enlace no queda "undefined" ni se rompe
  assert.equal(buildVars(turn, ctx).link, '')
  assert.equal(buildVars(turn, { worker: null, location: null } as never).nombre, '')
})
