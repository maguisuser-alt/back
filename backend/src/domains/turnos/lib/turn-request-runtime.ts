/**
 * Cableado real (Mongo, WhatsApp, correo) de las solicitudes de turno: las dependencias que usan
 * las rutas y los jobs. La lógica está en turn-requests.ts / turn-request-notify.ts (inyectable).
 */
import { getInternalServiceKey } from '../../../core/config.js'
import { sendEmail } from '../../../core/email/index.js'
import { isWhatsAppRelay, primaryBaseUrl } from '../../../whatsapp/relay.js'
import type { Company, DatabaseSchema, Location, Position, User } from '../types.js'
import { resolvePermissionLevels } from './access.js'
import { getCompaniesCollection, getLocationsCollection, getPositionsCollection, getUsersCollection } from './mongodb.js'
import { REQUEST_BUTTONS, buildTurnTemplateVars, dispatchEmailBatch, dispatchWhatsAppBatch, type NotifyDeps, type RequestContext } from './turn-request-notify.js'
import { mongoTurnRequestRepo } from './turn-requests-mongo.js'
import { getStatus, isWhatsAppTurnosEnabled } from './whatsapp-turnos.js'
import { normalizePhone, sendTemplate } from './whatsapp-templates.js'
import type { TurnRequestActor, TurnRequestsDeps } from '../routes/turn-requests.js'

const NO_ID = { projection: { _id: 0 } } as const

export async function loadActor(userId: string, tokenCompanyId: string): Promise<TurnRequestActor | null> {
  const user = (await (await getUsersCollection()).findOne({ id: userId } as never, { projection: { _id: 0, passwordHash: 0, faceDescriptor: 0, faceProfile: 0, biometric: 0 } })) as User | null
  if (!user || user.activa === false) return null
  const companyId = user.companyId || tokenCompanyId
  const [company, position] = await Promise.all([
    (await getCompaniesCollection()).findOne({ id: companyId } as never, NO_ID) as Promise<Company | null>,
    user.positionId ? ((await getPositionsCollection()).findOne({ id: user.positionId } as never, NO_ID) as Promise<Position | null>) : Promise.resolve(null),
  ])
  const db = { companies: company ? [company] : [], positions: position ? [position] : [], users: [user] } as unknown as DatabaseSchema
  return {
    id: user.id, companyId, role: user.role, cargo: user.cargo, nombreCompleto: user.nombreCompleto,
    levels: resolvePermissionLevels(db, user), timezone: company?.settings?.timezone,
  }
}

export async function getWorker(userId: string, companyId: string) {
  return (await (await getUsersCollection()).findOne(
    { id: userId, companyId } as never,
    { projection: { _id: 0, id: 1, nombreCompleto: 1, telefono: 1, correo: 1 } },
  )) as { id: string; nombreCompleto?: string; telefono?: string; correo?: string } | null
}

/** Sesión de WhatsApp: la de quien envió si está abierta; si no, la de la empresa; si ninguna, null. */
export function whatsappSender(companyId: string, preferredUserId: string): string | undefined | null {
  if (preferredUserId && getStatus(companyId, preferredUserId).status === 'open') return preferredUserId
  if (getStatus(companyId, undefined).status === 'open') return undefined
  return null
}

async function loadContext(turn: { companyId: string; assignedToUserId?: string; locationId?: string; request?: { sentByUserId: string } }): Promise<RequestContext> {
  const users = await getUsersCollection()
  const proj = { projection: { _id: 0, id: 1, nombreCompleto: 1, cargo: 1, telefono: 1, correo: 1 } }
  const [company, worker, sender, location] = await Promise.all([
    (await getCompaniesCollection()).findOne({ id: turn.companyId } as never, { projection: { _id: 0, id: 1, nombre: 1, 'settings.timezone': 1 } }) as Promise<Company | null>,
    turn.assignedToUserId ? (users.findOne({ id: turn.assignedToUserId, companyId: turn.companyId } as never, proj) as Promise<RequestContext['worker']>) : Promise.resolve(null),
    turn.request?.sentByUserId ? (users.findOne({ id: turn.request.sentByUserId, companyId: turn.companyId } as never, proj) as Promise<RequestContext['sender']>) : Promise.resolve(null),
    turn.locationId ? ((await getLocationsCollection()).findOne({ id: turn.locationId, companyId: turn.companyId } as never, { projection: { _id: 0, nombre: 1, latitud: 1, longitud: 1, direccion: 1 } }) as Promise<Location | null>) : Promise.resolve(null),
  ])
  return {
    company: { id: turn.companyId, nombre: company?.nombre ?? '', timezone: company?.settings?.timezone },
    worker, sender, location,
  }
}

export const notifyDeps: NotifyDeps = {
  repo: mongoTurnRequestRepo,
  loadContext,
  sendEmail,
  whatsappSender,
  appPublicUrl: process.env.APP_PUBLIC_URL,
  async sendWhatsApp(a) {
    const vars = buildTurnTemplateVars(a.turn, a.context, a.respuestaUrl)
    const reminderText = '⏰ Recordatorio: aún no respondes tu turno del {fecha} ({hora}) en {ubicacion}.\n\n⏳ Confirma antes de: *{limite}*\n\nResponde con los botones o aquí: {respuesta}'
    const r = await sendTemplate(
      a.companyId, 'turno_confirmacion', a.phone, vars,
      a.reminder ? reminderText : a.request.message, a.senderUserId,
      { buttons: REQUEST_BUTTONS(a.request.id), ensureRespuesta: true, ensureLimite: true, fallbackFooter: 'Responde 1 para aceptar, 2 si no puedes o 3 si necesitas ayuda.' },
    )
    return { sent: r.sent, id: r.id, reason: r.reason }
  },
}

let emailRunning = false
let whatsappRunning = false

/** Despacho de correo (los dos servidores). Ignora el llamado si ya hay una pasada en curso. */
export async function runEmailDispatch(nowMs = Date.now()): Promise<number> {
  if (emailRunning) return 0
  emailRunning = true
  try { return await dispatchEmailBatch({ ...notifyDeps, appPublicUrl: process.env.APP_PUBLIC_URL, log: (m) => console.warn(m) }, nowMs) }
  finally { emailRunning = false }
}

/** Despacho de WhatsApp (solo el servidor principal). */
export async function runWhatsAppDispatch(nowMs = Date.now()): Promise<number> {
  if (whatsappRunning || isWhatsAppRelay() || !isWhatsAppTurnosEnabled()) return 0
  whatsappRunning = true
  try { return await dispatchWhatsAppBatch({ ...notifyDeps, appPublicUrl: process.env.APP_PUBLIC_URL, log: (m) => console.warn(m) }, nowMs) }
  finally { whatsappRunning = false }
}

/** El respaldo "despierta" al principal para que despache WhatsApp; no espera la respuesta. */
export function kickPrimaryWhatsApp(fetchImpl: typeof fetch = fetch): void {
  try {
    const url = `${primaryBaseUrl()}/turnos/api/whatsapp-turnos/turn-requests/dispatch`
    void fetchImpl(url, {
      method: 'POST',
      headers: { 'x-ommex-internal': getInternalServiceKey(), 'x-ommex-wa-relayed': '1', 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(90_000), // el principal puede estar arrancando en frío
    }).catch(() => { /* el job del principal lo recogerá igual */ })
  } catch { /* nunca lanza */ }
}

/** Tras crear solicitudes: correo en este servidor y WhatsApp en el principal (local o por aviso). */
export function kickDispatch(): void {
  setImmediate(() => {
    void runEmailDispatch().catch((e) => console.warn('[solicitudes] correo inmediato:', e instanceof Error ? e.name : 'error'))
    if (isWhatsAppRelay()) kickPrimaryWhatsApp()
    else void runWhatsAppDispatch().catch((e) => console.warn('[solicitudes] whatsapp inmediato:', e instanceof Error ? e.name : 'error'))
  })
}

export function createTurnRequestsDeps(): TurnRequestsDeps {
  return {
    repo: mongoTurnRequestRepo,
    loadActor,
    getWorker,
    normalizePhone,
    whatsappEnabled: isWhatsAppTurnosEnabled,
    kickDispatch,
    now: () => Date.now(),
    appPublicUrl: () => process.env.APP_PUBLIC_URL,
  }
}
