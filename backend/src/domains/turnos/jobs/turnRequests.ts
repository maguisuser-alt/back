/**
 * Jobs de las solicitudes de turno (cada 60 s). Idempotentes y seguros con dos servidores a la vez:
 * toda escritura es condicional o se reclama de forma atómica (ver lib/turn-request-notify.ts).
 *
 *  - runTurnRequestJobs():          en AMBOS servidores → vencer, avisar al supervisor, despachar correo.
 *  - runTurnRequestWhatsAppJobs():  solo si !isWhatsAppRelay() → despachar WhatsApp y recordar.
 *
 * Con TURN_REQUESTS_ENABLED=false no hacen nada.
 */
import { isTurnRequestsEnabled } from '../../../core/config.js'
import { isWhatsAppRelay } from '../../../whatsapp/relay.js'
import { mongoTurnRequestRepo } from '../lib/turn-requests-mongo.js'
import { expireDueRequests } from '../lib/turn-requests.js'
import { sendRemindersBatch, sendSupervisorNotices } from '../lib/turn-request-notify.js'
import { notifyDeps, runEmailDispatch, runWhatsAppDispatch } from '../lib/turn-request-runtime.js'
import { isWhatsAppTurnosEnabled } from '../lib/whatsapp-turnos.js'

let running = false
let waRunning = false

export async function runTurnRequestJobs(nowMs = Date.now()): Promise<void> {
  if (!isTurnRequestsEnabled() || running) return
  running = true
  try {
    const expired = await expireDueRequests(mongoTurnRequestRepo, nowMs)
    const deps = { ...notifyDeps, appPublicUrl: process.env.APP_PUBLIC_URL, log: (m: string) => console.warn(m) }
    const notices = await sendSupervisorNotices(deps, nowMs)
    const emails = await runEmailDispatch(nowMs)
    if (expired || notices || emails) console.log(`[solicitudes] vencidas=${expired} avisos=${notices} correos=${emails}`)
  } finally {
    running = false
  }
}

export async function runTurnRequestWhatsAppJobs(nowMs = Date.now()): Promise<void> {
  if (!isTurnRequestsEnabled() || isWhatsAppRelay() || !isWhatsAppTurnosEnabled() || waRunning) return
  waRunning = true
  try {
    const sent = await runWhatsAppDispatch(nowMs)
    const reminders = await sendRemindersBatch({ ...notifyDeps, appPublicUrl: process.env.APP_PUBLIC_URL, log: (m) => console.warn(m) }, nowMs)
    if (sent || reminders) console.log(`[solicitudes] whatsapp=${sent} recordatorios=${reminders}`)
  } finally {
    waRunning = false
  }
}
