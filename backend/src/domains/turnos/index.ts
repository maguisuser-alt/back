/**
 * Dominio TURNOS: agrega sus routers (mismos paths /api/*) e inicializa su
 * conexión al pool único de MongoDB y su job de autocierre de turnos.
 *
 * Se monta en el backend unificado bajo el prefijo /turnos, por lo que las
 * rutas quedan como /turnos/api/... y /turnos/health.
 */
import { isWhatsAppRelay, onWhatsAppRelayChange, startWhatsAppFailoverMonitor, whatsAppRoute } from '../../whatsapp/relay.js'
import { Router } from 'express'
import swaggerUi from 'swagger-ui-express'
import { dbNameOf } from '../../core/mongo.js'
import { jsonAuth, jsonDefault, jsonUpload } from '../../core/body-limits.js'
import { rejectMongoOperators } from '../../core/sanitize.js'
import { loginRateLimit } from '../../core/rate-limit.js'
import { requireWhatsAppTurnosAccess } from './middleware/whatsapp-access.js'
import { requireAuth } from './middleware/auth.js'
import { openApiDocument } from './lib/openapi.js'
import { authRouter } from './routes/auth.js'
import { rootRouter } from './routes/root.js'
import { attendanceRouter } from './routes/attendance.js'
import { companiesRouter } from './routes/companies.js'
import { groupsRouter } from './routes/groups.js'
import { locationsRouter } from './routes/locations.js'
import { messagesRouter } from './routes/messages.js'
import { operationsRouter } from './routes/operations.js'
import { positionsRouter } from './routes/positions.js'
import { settingsRouter } from './routes/settings.js'
import { usersRouter } from './routes/users.js'
import { turnsRouter } from './routes/turns.js'
import { swapsRouter } from './routes/swaps.js'
import { reportsRouter } from './routes/reports.js'
import { whatsappTurnosRouter } from './routes/whatsapp-turnos.js'
import { whatsappConfigRouter } from './routes/whatsapp-config.js'
import { createTurnRequestsRouter } from './routes/turn-requests.js'
import { createPublicTurnRequestLimiter, createPublicTurnRequestsRouter } from './routes/public-turn-requests.js'
import { createTurnRequestsDeps } from './lib/turn-request-runtime.js'
import { mongoTurnRequestRepo } from './lib/turn-requests-mongo.js'
import { getCompaniesCollection } from './lib/mongodb.js'
import { runTurnRequestJobs, runTurnRequestWhatsAppJobs } from './jobs/turnRequests.js'
import { isWhatsAppTurnosEnabled, resumeSavedSessions, reconnectDroppedSessions } from './lib/whatsapp-turnos.js'
import { connectMongo, ensureTurnosIndexes } from './lib/mongodb.js'
import { runAutoCloseShifts } from './jobs/autoCloseShifts.js'
import { runTurnReminders } from './jobs/sendTurnReminders.js'
import { CLEANUP_INTERVAL_MS, runCleanup } from './jobs/cleanup.js'

export const turnosRouter = Router()

turnosRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'ommex-turnos', timestamp: new Date().toISOString() })
})

turnosRouter.get('/health/db', async (_req, res) => {
  try {
    const db = await connectMongo()
    await db.command({ ping: 1 })
    res.json({ status: 'connected', db: dbNameOf('turnos') })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    res.status(503).json({
      status: 'disconnected',
      error: message,
      hint: message.includes('SSL') || message.includes('tlsv1')
        ? 'MongoDB Atlas rechaza la conexión. Agrega 0.0.0.0/0 en Network Access de Atlas.'
        : 'Verifica MONGODB_URI y la configuración de red.',
    })
  }
})

turnosRouter.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiDocument))

// Límites de cuerpo y de intentos (ver core/body-limits.ts y core/rate-limit.ts).
turnosRouter.use('/api/auth/login', loginRateLimit(), jsonAuth)
turnosRouter.use('/api/root/login', loginRateLimit(), jsonAuth)
turnosRouter.use(['/api/attendance', '/api/whatsapp-turnos', '/api/whatsapp-config'], jsonUpload)
turnosRouter.use(jsonDefault)
// Rechaza operadores de MongoDB en el body (inyección NoSQL, QA-12).
turnosRouter.use(rejectMongoOperators)

// Enlace público de respuesta a una solicitud de turno: SIN sesión, con límite de tasa por IP.
// Va antes de las rutas con requireAuth. Ver routes/public-turn-requests.ts.
turnosRouter.use('/api/public/turn-requests', createPublicTurnRequestLimiter(), createPublicTurnRequestsRouter({
  repo: mongoTurnRequestRepo,
  now: () => Date.now(),
  async getCompanyName(companyId) {
    const c = (await (await getCompaniesCollection()).findOne({ id: companyId } as never, { projection: { _id: 0, nombre: 1 } })) as { nombre?: string } | null
    return c?.nombre ?? ''
  },
}))

turnosRouter.use('/api/auth', authRouter)
turnosRouter.use('/api/root', rootRouter)
turnosRouter.use('/api/attendance', attendanceRouter)
turnosRouter.use('/api/companies', companiesRouter)
turnosRouter.use('/api/groups', groupsRouter)
turnosRouter.use('/api/locations', locationsRouter)
turnosRouter.use('/api/messages', messagesRouter)
turnosRouter.use('/api/operations', operationsRouter)
turnosRouter.use('/api/positions', positionsRouter)
turnosRouter.use('/api/settings', settingsRouter)
turnosRouter.use('/api/users', usersRouter)
turnosRouter.use('/api/turns', turnsRouter)
// Solicitudes de turno con respuesta (plan 2026-12-12). Kill switch: TURN_REQUESTS_ENABLED=false.
turnosRouter.use('/api/turn-requests', requireAuth, createTurnRequestsRouter(createTurnRequestsDeps()))
turnosRouter.use('/api/swaps', swapsRouter)
turnosRouter.use('/api/reports', reportsRouter)

// WhatsApp de Turnos: solo se monta si está habilitado por configuración.
if (isWhatsAppTurnosEnabled()) {
  // Requiere JWT de turnos (o llamada interna de trazabilidad); antes era público (QA-06).
  // Decide en cada petición: reenvío al principal o WhatsApp local (ver whatsapp/relay.ts).
  turnosRouter.use('/api/whatsapp-turnos', requireWhatsAppTurnosAccess, whatsAppRoute(whatsappTurnosRouter, '/turnos/api/whatsapp-turnos'))
  turnosRouter.use('/api/whatsapp-config', whatsappConfigRouter)
  console.log('[turnos] WhatsApp Turnos habilitado (ENABLE_WHATSAPP_TURNOS=true).')
}

const AUTO_CLOSE_INTERVAL_MS = 10 * 60 * 1000
const REMINDER_INTERVAL_MS = 5 * 60 * 1000
const TURN_REQUEST_INTERVAL_MS = 60 * 1000

/** Evita programar el mantenimiento de WhatsApp más de una vez. */
let whatsappMaintenanceStarted = false

/**
 * Mantiene WhatsApp de Turnos activo: reanuda al arrancar las sesiones con
 * credenciales guardadas y reconecta periódicamente las que queden caídas
 * (misma lógica unificada que usa trazabilidad).
 */
function startWhatsAppMaintenance() {
  if (whatsappMaintenanceStarted) return
  if (!isWhatsAppTurnosEnabled()) return
  whatsappMaintenanceStarted = true
  startWhatsAppFailoverMonitor()
  // En modo reenvío el principal mantiene las sesiones; al pasar a local
  // (conmutación automática) se reanudan aquí las guardadas.
  if (!isWhatsAppRelay()) void resumeSavedSessions()
  onWhatsAppRelayChange((relay) => { if (!relay) void resumeSavedSessions() })
  setInterval(() => { if (!isWhatsAppRelay()) void reconnectDroppedSessions() }, 60_000)
}

/** Inicializa el dominio: conexión (lazy) y job de autocierre de turnos. */
export async function initTurnos(): Promise<void> {
  try {
    await connectMongo()
    console.log('[turnos] MongoDB conectado.')
    void ensureTurnosIndexes().catch((e) => console.warn('[turnos] No se pudieron crear índices:', e instanceof Error ? e.message : e))
  } catch (err) {
    console.warn('[turnos] MongoDB no disponible al iniciar; se reintentará por request.', err instanceof Error ? err.message : err)
  }
  startWhatsAppMaintenance()
  void runAutoCloseShifts().catch(() => {})
  setInterval(() => { void runAutoCloseShifts().catch(() => {}) }, AUTO_CLOSE_INTERVAL_MS)
  // Limpieza diaria de datos de bajo valor (retraso inicial para no competir con el arranque)
  setTimeout(() => { void runCleanup().catch(() => {}) }, 5 * 60 * 1000)
  setInterval(() => { void runCleanup().catch(() => {}) }, CLEANUP_INTERVAL_MS)
  // Recordatorios de turno por WhatsApp (no hace nada si el canal está apagado)
  // En el servidor de respaldo (modo reenvío) los envía solo el principal.
  // Solicitudes de turno: vencer, avisar y despachar correo en AMBOS servidores (idempotente, con reclamo);
  // WhatsApp y recordatorio solo en el principal. Retraso inicial para no competir con el arranque.
  setTimeout(() => {
    setInterval(() => { void runTurnRequestJobs().catch((e) => console.warn('[solicitudes]', e instanceof Error ? e.name : 'error')) }, TURN_REQUEST_INTERVAL_MS)
    // runTurnRequestWhatsAppJobs no hace nada mientras este servidor reenvía (se decide en cada vuelta).
    setInterval(() => { void runTurnRequestWhatsAppJobs().catch((e) => console.warn('[solicitudes]', e instanceof Error ? e.name : 'error')) }, TURN_REQUEST_INTERVAL_MS)
  }, 20_000)
  setInterval(() => { if (!isWhatsAppRelay()) void runTurnReminders().catch((e) => console.warn('[recordatorios]', e instanceof Error ? e.message : e)) }, REMINDER_INTERVAL_MS)
}
