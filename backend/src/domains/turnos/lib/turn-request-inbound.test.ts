import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Turn } from '../types.js'

process.env.JWT_SECRET = 'jwt-de-prueba-solicitudes'
const inb = await import('./turn-request-inbound.ts')
const lib = await import('./turn-requests.ts')
const { MemoryTurnRequestRepo } = await import('./turn-requests-repo.ts')

const NOW = Date.parse('2026-12-12T15:00:00.000Z')
let repo: InstanceType<typeof MemoryTurnRequestRepo>
let replies: Array<{ phone: string; text: string; companyId: string }>

const JID = '573001234567@s.whatsapp.net'
const deps = (nowMs = NOW + 60_000) => ({ repo, nowMs, reply: async (a: { companyId: string; phone: string; text: string }) => { replies.push({ phone: a.phone, text: a.text, companyId: a.companyId }) } }) as never

async function send(turnId: string, phoneRaw = '3001234567', workerId = 'w1') {
  await lib.createTurnRequests(repo, {
    companyId: 'c1', timezone: 'America/Bogota', actor: { id: 'sup1', name: 'Ana' }, nowMs: NOW, whatsappEnabled: true,
    normalizePhone: (r) => `57${r}`, getWorker: async () => ({ id: workerId, nombreCompleto: 'Carlos', telefono: phoneRaw, correo: 'c@ejemplo.com' }),
  }, { turnIds: [turnId], channels: ['whatsapp'], resend: false })
  return repo.get(turnId).request!.id
}
const mk = (id: string, over: Partial<Turn> = {}) => repo.add({ id, companyId: 'c1', titulo: 'Bodega', fecha: '2026-12-13', hora: '11:00', estado: 'asignado', creadoPorUserId: 'sup1', assignedToUserId: 'w1', assignedToUserName: 'Carlos', createdAt: '', updatedAt: '', ...over } as Turn)
const msg = (over: Partial<import('./turn-request-inbound.ts').InboundMessage> = {}) => ({ companyId: 'c1', remoteJid: JID, ...over })

beforeEach(() => { repo = new MemoryTurnRequestRepo(); replies = []; mk('t1') })

test('resolveSenderPhone: s.whatsapp.net, @lid con y sin alternativa, grupos y sufijo de dispositivo', () => {
  assert.equal(inb.resolveSenderPhone('573001234567@s.whatsapp.net'), '573001234567')
  assert.equal(inb.resolveSenderPhone('573001234567:12@s.whatsapp.net'), '573001234567')
  assert.equal(inb.resolveSenderPhone('123456789012345@lid', '573001234567@s.whatsapp.net'), '573001234567')
  assert.equal(inb.resolveSenderPhone('123456789012345@lid'), null)
  assert.equal(inb.resolveSenderPhone('123456789012345@lid', '999@lid'), null)
  assert.equal(inb.resolveSenderPhone('120363@g.us'), null)
  assert.equal(inb.resolveSenderPhone(undefined), null)
})

test('recognizeText: sí, no, ayuda, sin tildes y signos; otro texto no es respuesta', () => {
  for (const t of ['1', 'Sí', 'SI', 'acepto', 'Confirmo!', ' ok ', 'listo.']) assert.equal(inb.recognizeText(t), 'si', t)
  for (const t of ['2', 'No', 'no puedo', 'NO PUEDO!']) assert.equal(inb.recognizeText(t), 'no', t)
  for (const t of ['3', 'Ayuda', '¡ayuda!']) assert.equal(inb.recognizeText(t), 'ayuda', t)
  for (const t of ['gracias', 'no sé', 'sí puedo pero tarde', '', null, '10', 'nopuedo']) assert.equal(inb.recognizeText(t as never), null, String(t))
  assert.equal(inb.recognizeLegacyId('turno_confirmacion:confirmo'), 'si')
  assert.equal(inb.recognizeLegacyId('turno_confirmacion:no_puedo'), 'no')
  assert.equal(inb.recognizeLegacyId('custom:abc123:acepto'), 'si')
  assert.equal(inb.recognizeLegacyId('otra:cosa'), null)
})

test('regla 1: botón Acepto → aceptada vía whatsapp, turno confirmado y respuesta al trabajador', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: `treq:${rid}:si` }))
  assert.deepEqual(r, { turnId: 't1', requestId: rid, rule: 'boton', result: 'aplicada' })
  const t = repo.get('t1')
  assert.equal(t.estado, 'confirmado')
  assert.equal(t.request!.status, 'aceptada')
  assert.equal(t.request!.respondedVia, 'whatsapp')
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /Registramos que asistirás a tu turno del 2026-12-13 11:00/)
  assert.equal(replies[0].phone, '573001234567')
})

test('regla 1: botón No puedo → rechazada con motivo automático y novedad', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: `treq:${rid}:no` }))
  assert.equal(r!.result, 'aplicada')
  const t = repo.get('t1')
  assert.equal(t.estado, 'rechazado')
  assert.equal(t.request!.reason, 'Indicó por WhatsApp que no puede asistir.')
  assert.equal(t.novedades![0].tipo, 'rechazo')
  assert.match(replies[0].text, /no puedes asistir/)
})

test('duplicado: Baileys reentrega o doble toque → duplicada y sin segunda respuesta ni cambios', async () => {
  const rid = await send('t1')
  await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: `treq:${rid}:si` }))
  const snapshot = JSON.stringify(repo.get('t1'))
  replies = []
  const r = await inb.handleTurnRequestInbound(deps(NOW + 90_000), msg({ selectedRowId: `treq:${rid}:si` }))
  assert.equal(r!.result, 'duplicada')
  assert.equal(replies.length, 0)
  assert.equal(JSON.stringify(repo.get('t1')), snapshot)
})

test('regla 1: botón de otro número → remitente_no_coincide, evento y sin cambios', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '573119998888@s.whatsapp.net', selectedRowId: `treq:${rid}:si` }))
  assert.equal(r!.result, 'remitente_no_coincide')
  const t = repo.get('t1')
  assert.equal(t.estado, 'asignado')
  assert.equal(t.request!.status, 'enviada')
  assert.equal(t.request!.events.at(-1)!.type, 'remitente_no_coincide')
  assert.equal(replies.length, 0)
})

test('@lid con remoteJidAlt: se verifica con el número real', async () => {
  const rid = await send('t1')
  const wrong = await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '1234@lid', remoteJidAlt: '573119998888@s.whatsapp.net', selectedRowId: `treq:${rid}:si` }))
  assert.equal(wrong!.result, 'remitente_no_coincide')
  const right = await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '1234@lid', remoteJidAlt: JID, selectedRowId: `treq:${rid}:si` }))
  assert.equal(right!.result, 'aplicada')
  assert.equal(right!.note, undefined)
})

test('@lid sin alternativa: el botón se acepta y queda marcado como remitente no verificado', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '1234@lid', selectedRowId: `treq:${rid}:si` }))
  assert.equal(r!.result, 'aplicada')
  assert.equal(r!.note, 'remitente no verificado')
  assert.equal(repo.get('t1').request!.events.at(-1)!.note, 'remitente no verificado')
  assert.equal(repo.get('t1').estado, 'confirmado')
})

test('@lid sin alternativa y SIN botón (solo texto) no responde nada', async () => {
  await send('t1')
  assert.equal(await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '1234@lid', body: 'si' })), null)
  assert.equal(repo.get('t1').request!.status, 'enviada')
})

test('regla 2: mensaje citado con texto reconocido', async () => {
  await send('t1')
  repo.turns.get('t1')!.request!.waMessageId = 'WAMID-OUT-1'
  const r = await inb.handleTurnRequestInbound(deps(), msg({ quotedId: 'WAMID-OUT-1', body: 'Acepto' }))
  assert.equal(r!.rule, 'citado')
  assert.equal(r!.result, 'aplicada')
  assert.equal(repo.get('t1').request!.status, 'aceptada')
  // texto no reconocido citando: no pasa nada
  await send('t1') // dedupe
  const none = await inb.handleTurnRequestInbound(deps(), msg({ quotedId: 'WAMID-OUT-1', body: 'gracias' }))
  assert.equal(none, null)
})

test('regla 2: citado desde otro número → remitente_no_coincide', async () => {
  await send('t1')
  repo.turns.get('t1')!.request!.waMessageId = 'WAMID-OUT-1'
  const r = await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '573119998888@s.whatsapp.net', quotedId: 'WAMID-OUT-1', body: '1' }))
  assert.equal(r!.result, 'remitente_no_coincide')
  assert.equal(repo.get('t1').request!.status, 'enviada')
})

test('regla 3: única pendiente del número con texto "1", "no puedo" y id antiguo', async () => {
  await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ body: '1' }))
  assert.deepEqual([r!.rule, r!.result, r!.turnId], ['unico_pendiente', 'aplicada', 't1'])
  assert.equal(repo.get('t1').request!.respondedVia, 'whatsapp')

  mk('t2', { assignedToUserId: 'w2' }); await send('t2', '3001234567', 'w2')
  const legacy = await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: 'turno_confirmacion:no_puedo' }))
  assert.equal(legacy!.result, 'aplicada')
  assert.equal(repo.get('t2').estado, 'rechazado')
})

test('regla 3: dos pendientes del mismo número → ambigua, nada cambia y se avisa', async () => {
  mk('t2', { fecha: '2026-12-14' })
  await send('t1'); await send('t2')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ body: 'si' }))
  assert.equal(r!.result, 'ambigua')
  for (const id of ['t1', 't2']) {
    const t = repo.get(id)
    assert.equal(t.request!.status, 'enviada')
    assert.equal(t.estado, 'asignado')
    assert.equal(t.request!.events.at(-1)!.type, 'respuesta_ambigua')
  }
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /varias solicitudes pendientes/)
})

test('regla 3: sin pendientes, número desconocido, @lid sin alternativa y texto ajeno', async () => {
  assert.equal((await inb.handleTurnRequestInbound(deps(), msg({ body: 'si' })))!.result, 'sin_coincidencia')
  await send('t1')
  assert.equal((await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: '573119998888@s.whatsapp.net', body: 'si' })))!.result, 'sin_coincidencia')
  assert.equal(await inb.handleTurnRequestInbound(deps(), msg({ body: 'Buenos días' })), null)
  assert.equal(repo.get('t1').request!.status, 'enviada')
  // una solicitud vencida (perezosa) no cuenta como pendiente
  const late = await inb.handleTurnRequestInbound(deps(Date.parse(repo.get('t1').request!.expiresAt) + 1000), msg({ body: 'si' }))
  assert.equal(late!.result, 'sin_coincidencia')
  assert.equal(repo.get('t1').estado, 'asignado')
})

test('otra empresa: el mensaje de la sesión de c2 no toca solicitudes de c1', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ companyId: 'c2', selectedRowId: `treq:${rid}:si` }))
  assert.equal(r!.result, 'sin_coincidencia')
  assert.equal(repo.get('t1').request!.status, 'enviada')
  const none = await inb.handleTurnRequestInbound(deps(), msg({ companyId: 'c2', body: 'si' }))
  assert.equal(none!.result, 'sin_coincidencia')
  // sesión sin empresa (null) puede resolver por id de solicitud
  assert.equal((await inb.handleTurnRequestInbound(deps(), msg({ companyId: null, selectedRowId: `treq:${rid}:si` })))!.result, 'aplicada')
})

test('botón de una solicitud vencida o reemplazada: se avisa que venció y no se cambia nada', async () => {
  const rid = await send('t1')
  const after = Date.parse(repo.get('t1').request!.expiresAt) + 1000
  const r = await inb.handleTurnRequestInbound(deps(after), msg({ selectedRowId: `treq:${rid}:si` }))
  assert.equal(r!.result, 'sin_coincidencia')
  assert.equal(r!.note, 'EXPIRED')
  assert.match(replies[0].text, /venció/)
  assert.equal(repo.get('t1').estado, 'asignado')
  const none = await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: 'treq:treq_zzzzzzzzzzzz:si' }))
  assert.equal(none!.result, 'sin_coincidencia')
})

test('ayuda: evento y aviso al supervisor, la solicitud sigue enviada; el doble toque no duplica', async () => {
  const rid = await send('t1')
  const r = await inb.handleTurnRequestInbound(deps(), msg({ selectedRowId: `treq:${rid}:ayuda` }))
  assert.equal(r!.result, 'aplicada')
  const q = repo.get('t1').request!
  assert.equal(q.status, 'enviada')
  assert.equal(q.events.at(-1)!.type, 'ayuda')
  assert.deepEqual(q.supervisorNotice, { status: 'pendiente', kind: 'ayuda' })
  assert.equal(repo.get('t1').estado, 'asignado')
  const again = await inb.handleTurnRequestInbound(deps(NOW + 120_000), msg({ selectedRowId: `treq:${rid}:ayuda` }))
  assert.equal(again!.result, 'duplicada')
  assert.equal(repo.get('t1').request!.events.filter((e) => e.type === 'ayuda').length, 1)
})

test('mensajes que no son respuestas devuelven null y nunca lanzan', async () => {
  assert.equal(await inb.handleTurnRequestInbound(deps(), msg({ body: null })), null)
  assert.equal(await inb.handleTurnRequestInbound(deps(), msg({ remoteJid: undefined, body: 'si' })), null)
  const broken = { ...deps(), repo: { getTurnByRequestId: async () => { throw new Error('mongo caído') } } } as never
  assert.equal(await inb.handleTurnRequestInbound(broken, msg({ selectedRowId: 'treq:treq_aaaaaaaaaaaa:si' })), null)
})
