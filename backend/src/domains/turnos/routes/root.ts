import { createHash, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { getRootCredentials } from '../../../core/config.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { deleteCompany } from '../lib/database.js'
import { getCompaniesCollection, getUsersCollection, getDb } from '../lib/mongodb.js'
import { requireAuth, requireRoot } from '../middleware/auth.js'
import { invalidateAccess } from '../lib/access-cache.js'
import { checkStatusChange } from '../lib/user-admin.js'
import { applyRootFeatures } from '../../trazabilidad/routes/settings.js'
import { readTracerStates, toTracerState, type TracerState } from '../../trazabilidad/lib/tracer-features-admin.js'
import { getServerRouting, parsePreferred, setServerRouting } from '../../../core/server-routing.js'
import { closeUserSessions, enforceLimit, listSessionsByUser, parseSessionLimit, resolveSessionLimit } from '../lib/user-sessions.js'
import { buildRootTracerSettings, flattenTracerState } from '../lib/root-tracer.js'
import { diffChanges, insertConfigAudit, maskEmailList, recordConfigAudit } from '../lib/config-audit.js'
import { assignableCatalog, baseModulesFor, controlledModulesFor, effectiveEnabledModules } from '../lib/position-access.js'
import { defaultPermissionsByRole, type AccessModule, type CompanySettings, type CompanyType } from '../types.js'

export const rootRouter = Router()

/**
 * Lleva los ajustes de trazabilidad de la empresa al dominio de trazabilidad.
 * Es el mismo backend, así que se llama directo (antes se hacía PUT a
 * TRACER_API_URL, que apuntaba al frontend en Vercel y no llegaba nunca).
 * Devuelve false si falló, para avisar al root.
 */
async function syncTracerFeatures(companyId: string, settings: Record<string, unknown>): Promise<boolean> {
  try {
    await applyRootFeatures(companyId, settings)
    return true
  } catch (err) {
    console.error('[root] No se pudo sincronizar features con trazabilidad:', err)
    return false
  }
}

/** Módulos que el root puede asignar (los desconocidos se descartan). */
const KNOWN_MODULES = new Set<string>([
  ...defaultPermissionsByRole.admin.empresa, ...defaultPermissionsByRole.admin.academia,
  'trazabilidad', 'academia', 'whatsapp-turnos', 'teletrabajo',
])

// ── Credenciales root ───────────────────────────────────────────────────────
// Se leen de ROOT_USERNAME / ROOT_PASSWORD (Render → Environment) en core/config.ts.
// Ya no hay contraseña por defecto en el código: sin ROOT_PASSWORD el login root
// queda deshabilitado (503 ROOT_DISABLED) y se avisa por consola al arrancar.
getRootCredentials('turnos/root')

/** Comparación en tiempo constante para no filtrar información por tiempos de respuesta. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

// ── POST /api/root/login ────────────────────────────────────────────────────
rootRouter.post('/login', (request, response) => {
  const rootCredentials = getRootCredentials('turnos/root')
  if (!rootCredentials) {
    response.status(503).json({ code: 'ROOT_DISABLED', message: 'El acceso root está deshabilitado: falta configurar ROOT_PASSWORD en el servidor.' })
    return
  }
  const { username, password } = request.body as { username?: string; password?: string }

  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
    response.status(400).json({ message: 'Username y password son requeridos.' })
    return
  }

  if (!safeEqual(username, rootCredentials.username) || !safeEqual(password, rootCredentials.password)) {
    response.status(401).json({ message: 'Credenciales root inválidas.' })
    return
  }

  const token = signToken({
    userId: 'root',
    companyId: 'root',
    role: 'root',
  })

  response.json({ token, user: { role: 'root', username: 'root' } })
})

// ── Todas las rutas siguientes requieren autenticación root ─────────────────
rootRouter.use(requireAuth, requireRoot)

// ── GET /api/root/companies ─────────────────────────────────────────────────
rootRouter.get('/companies', async (_request, response) => {
  const companiesCol = await getCompaniesCollection()
  const usersCol = await getUsersCollection()

  const companies = await companiesCol.find({}).toArray()

  // Estado real de trazabilidad (company_settings) con UNA sola consulta `$in`. Si falla, el panel usa la copia.
  let tracerStates: Record<string, TracerState> = {}
  let tracerStatesOk = true
  try {
    tracerStates = await readTracerStates(companies.map((c) => c.id))
  } catch (err) {
    tracerStatesOk = false
    console.error('[root] No se pudo leer el estado de trazabilidad:', err instanceof Error ? err.message : err)
  }

  const companiesWithStats = await Promise.all(
    companies.map(async (company) => {
      const adminCount = await usersCol.countDocuments({ companyId: company.id, role: 'admin' })
      const employeeCount = await usersCol.countDocuments({ companyId: company.id })
      const inactiveCount = await usersCol.countDocuments({ companyId: company.id, activa: false } as never)

      return {
        id: company.id,
        nombre: company.nombre,
        nit: company.nit,
        correo: company.correo,
        telefono: company.telefono,
        direccion: company.direccion,
        ciudad: company.ciudad,
        tipo: company.tipo,
        activa: company.activa ?? true,
        enabledModules: company.enabledModules,
        // Lo que ve el cargo: enabledModules ?? valores por defecto del tipo (el panel puede pintar lo mismo).
        effectiveEnabledModules: effectiveEnabledModules(company.tipo ?? 'empresa', company.enabledModules),
        // Módulos asignables a un cargo (interruptores del panel + base) y los base ("Incluido siempre").
        assignableModules: assignableCatalog(company.tipo ?? 'empresa', company.enabledModules).map((e) => e.module),
        baseModules: baseModulesFor(company.tipo ?? 'empresa'),
        controlledModules: controlledModulesFor(company.tipo ?? 'empresa'),
        trazabilidadSettings: company.settings?.trazabilidadSettings,
        // Sin documento en company_settings el backend usa los valores por defecto: se informan igual.
        // Si la lectura falló no se inventa un estado (el panel usa la copia).
        ...(tracerStates[company.id]
          ? { tracerState: tracerStates[company.id] }
          : tracerStatesOk ? { tracerState: toTracerState({}) } : {}),
        adminCount,
        employeeCount,
        inactiveCount,
        maxSessionsPerUser: resolveSessionLimit(undefined, company.maxSessionsPerUser),
        createdAt: company.createdAt,
      }
    }),
  )

  response.json(companiesWithStats)
})

// ── PATCH /api/root/companies/:companyId ────────────────────────────────────
rootRouter.patch('/companies/:companyId', async (request, response) => {
  const { companyId } = request.params
  const { activa, nombre, nit, correo, telefono, direccion, ciudad, tipo } = request.body as {
    activa?: boolean
    nombre?: string
    nit?: string
    correo?: string
    telefono?: string
    direccion?: string
    ciudad?: string
    tipo?: CompanyType
  }

  const update: Record<string, unknown> = {}

  if (typeof activa === 'boolean') update.activa = activa
  if (typeof nombre === 'string' && nombre.trim()) update.nombre = nombre.trim()
  if (typeof nit === 'string' && nit.trim()) update.nit = nit.trim()
  if (typeof correo === 'string' && correo.trim()) update.correo = correo.trim()
  if (typeof telefono === 'string') update.telefono = telefono.trim()
  if (typeof direccion === 'string') update.direccion = direccion.trim()
  if (typeof ciudad === 'string') update.ciudad = ciudad.trim()
  if (tipo === 'empresa' || tipo === 'academia') update.tipo = tipo

  if (Object.keys(update).length === 0) {
    response.status(400).json({ message: 'Envía al menos un campo válido para actualizar la empresa.' })
    return
  }

  const companiesCol = await getCompaniesCollection()
  const currentCompany = await companiesCol.findOne({ id: companyId })
  if (!currentCompany) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }

  if (typeof update.nit === 'string' && update.nit !== currentCompany.nit) {
    const existing = await companiesCol.findOne({ nit: update.nit, id: { $ne: companyId } as any })
    if (existing) {
      response.status(409).json({ message: 'Ya existe otra empresa con ese NIT.' })
      return
    }
  }

  const result = await companiesCol.updateOne(
    { id: companyId },
    { $set: update },
  )

  if (result.matchedCount === 0) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }
  invalidateAccess({ companyId })

  response.json({
    message: typeof activa === 'boolean'
      ? `Empresa ${activa ? 'activada' : 'desactivada'} correctamente.`
      : 'Empresa actualizada correctamente.',
    company: {
      ...currentCompany,
      ...update,
    },
  })
})

// ── POST /api/root/companies/:companyId/assign-admin ────────────────────────
rootRouter.post('/companies/:companyId/assign-admin', async (request, response) => {
  const { companyId } = request.params
  const { userId } = request.body as { userId?: string }

  if (!userId) {
    response.status(400).json({ message: 'El campo "userId" es requerido.' })
    return
  }

  const companiesCol = await getCompaniesCollection()
  const usersCol = await getUsersCollection()

  const company = await companiesCol.findOne({ id: companyId })
  if (!company) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }

  const user = await usersCol.findOne({ id: userId })
  if (!user) {
    response.status(404).json({ message: 'Usuario no encontrado.' })
    return
  }

  await usersCol.updateOne(
    { id: userId },
    { $set: { companyId, role: 'admin' } },
  )
  invalidateAccess({ userId, companyId })

  response.json({ message: `Usuario ${user.nombreCompleto} asignado como admin de ${company.nombre}.` })
})

// ── POST /api/root/companies — crear empresa (sin admin) ────────────────────
rootRouter.post('/companies', async (request, response) => {
  const body = request.body as {
    nombre?: string
    nit?: string
    correo?: string
    telefono?: string
    direccion?: string
    ciudad?: string
    tipo?: CompanyType
  }

  if (!body.nombre || !body.nit || !body.correo) {
    response.status(400).json({ message: 'nombre, nit y correo son requeridos.' })
    return
  }

  const companiesCol = await getCompaniesCollection()

  // Verificar NIT duplicado
  const existing = await companiesCol.findOne({ nit: body.nit })
  if (existing) {
    response.status(409).json({ message: 'Ya existe una empresa con ese NIT.' })
    return
  }

  const tipo: CompanyType = body.tipo ?? 'empresa'

  const defaultModules: AccessModule[] = tipo === 'empresa'
    ? ['dashboard', 'turnos-fijos', 'turnos-rotativos', 'horas-extras-recargos', 'geolocalizacion', 'permisos-ausencias', 'biometria-facial', 'teletrabajo', 'facturacion', 'informes', 'configuracion', 'whatsapp-turnos']
    : ['dashboard', 'asistencia-clase', 'codigo-qr', 'asistencia-docente', 'porcentaje-asistencia', 'justificaciones', 'alertas-inasistencia', 'eventos-talleres', 'informes', 'configuracion', 'whatsapp-turnos']

  const defaultSettings: CompanySettings = {
    requireBiometric: true,
    requirePhoto: true,
    requireLocationValidation: true,
    allowAutoCloseMinutes: 480,
    defaultConfirmHoursLimit: 4,
    timezone: 'America/Bogota',
  }

  const newCompany = {
    id: `comp-${Date.now()}`,
    nombre: body.nombre,
    nit: body.nit,
    correo: body.correo,
    telefono: body.telefono,
    direccion: body.direccion,
    ciudad: body.ciudad,
    tipo,
    enabledModules: defaultModules,
    settings: defaultSettings,
    activa: true,
    createdAt: new Date().toISOString(),
  }

  await companiesCol.insertOne(newCompany as any)

  response.status(201).json(newCompany)
})

// ── PATCH /api/root/companies/:companyId/modules ────────────────────────────
// Habilita o deshabilita módulos específicos para una empresa.
// Body: { enabledModules: AccessModule[], trazabilidadSettings?: { activityLog?, sendEmail?, emailTo? } }
rootRouter.patch('/companies/:companyId/modules', async (request, response) => {
  const { companyId } = request.params
  const { enabledModules, trazabilidadSettings } = request.body as {
    enabledModules?: AccessModule[]
    trazabilidadSettings?: {
      sheetsEnabled?: boolean
      activityLog?: boolean
      sendEmail?: boolean
      emailTo?: string
      whatsappTrazabilidad?: boolean
      whatsappUnified?: boolean
      whatsappAudio?: boolean
      whatsappCatalog?: boolean
      whatsappDocument?: boolean
      markerEditor?: boolean
      registrarActividad?: boolean
      scannerEnabled?: boolean
      addProduct?: boolean
      selectImage?: boolean
      pasteImage?: boolean
      // Opcionales: solo se aplican si llegan como booleanos (un panel viejo no las envía).
      locationsEnabled?: boolean
      dataImport?: boolean
      dataExport?: boolean
      dataWhatsapp?: boolean
      sendWhatsapp?: boolean
      sendCorreo?: boolean
      watermark?: boolean
      watermarkDate?: boolean
      watermarkTime?: boolean
      watermarkLocation?: boolean
      mfeEnabled?: boolean
      mfeExposeComponents?: boolean
      mfeEventBus?: boolean
      mfeDisableSharedPermissions?: boolean
      operationTypesLimit?: number
    }
  }

  if (!Array.isArray(enabledModules)) {
    response.status(400).json({ message: 'enabledModules (array) es requerido.' })
    return
  }
  // Solo módulos conocidos y sin repetir (evita basura o duplicados en la empresa).
  const cleanModules = [...new Set(enabledModules.filter((m) => typeof m === 'string' && KNOWN_MODULES.has(m)))] as AccessModule[]

  const companiesCol = await getCompaniesCollection()

  const update: Record<string, unknown> = { enabledModules: cleanModules }
  let syncPlan: ReturnType<typeof buildRootTracerSettings> | null = null
  if (trazabilidadSettings && typeof trazabilidadSettings === 'object') {
    // Copia anterior del correo: el root solo lo propaga a company_settings si lo cambió (ADR 0010).
    const prev = (await companiesCol.findOne(
      { id: companyId } as never,
      { projection: { _id: 0, 'settings.trazabilidadSettings.emailTo': 1 } },
    )) as { settings?: { trazabilidadSettings?: { emailTo?: string } } } | null
    if (!prev) {
      response.status(404).json({ message: 'Empresa no encontrada.' })
      return
    }
    syncPlan = buildRootTracerSettings(trazabilidadSettings as Record<string, unknown>, prev.settings?.trazabilidadSettings?.emailTo)
    update['settings.trazabilidadSettings'] = syncPlan.copy
  }

  const result = await companiesCol.updateOne(
    { id: companyId },
    { $set: update },
  )

  if (result.matchedCount === 0) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }

  invalidateAccess({ companyId })

  // Los ajustes de trazabilidad se aplican antes de responder: el root sabe si
  // llegaron (antes se lanzaban en segundo plano y se perdían sin aviso).
  let tracerSynced: boolean | undefined
  let tracerState: TracerState | undefined
  if (syncPlan) {
    // Estado previo para auditar solo lo que cambió (de buen esfuerzo: nunca bloquea al root).
    let before: TracerState | undefined
    try { before = (await readTracerStates([companyId]))[companyId] ?? toTracerState({}) } catch { before = undefined }
    tracerSynced = await syncTracerFeatures(companyId, syncPlan.sync)
    if (tracerSynced) {
      try {
        tracerState = (await readTracerStates([companyId]))[companyId] ?? toTracerState({})
        if (before && tracerState) {
          await recordConfigAudit({ insertAudit: insertConfigAudit }, {
            companyId, area: 'root-tracer', actorUserId: 'root',
            changes: diffChanges(flattenTracerState(before), flattenTracerState(tracerState), { emailTo: (v) => maskEmailList(String(v ?? '')) }),
          })
        }
      } catch (err) {
        console.error('[root] No se pudo leer o auditar el estado de trazabilidad:', err instanceof Error ? err.message : err)
      }
    }
  }

  response.json({
    message: tracerSynced === false
      ? 'Módulos guardados, pero no se pudieron aplicar los ajustes de trazabilidad. Intenta de nuevo.'
      : 'Módulos actualizados correctamente.',
    enabledModules: cleanModules,
    trazabilidadSettings: update['settings.trazabilidadSettings'],
    // true/false solo cuando llegaron ajustes de trazabilidad; false = el módulo se guardó pero la sincronización falló.
    ...(tracerSynced !== undefined ? { tracerSynced } : {}),
    ...(tracerState ? { tracerState } : {}),
  })
})

// ── GET /api/root/companies/:companyId/users ────────────────────────────────
// Lista los empleados/usuarios de una empresa (contexto root).
rootRouter.get('/companies/:companyId/users', async (request, response) => {
  const { companyId } = request.params

  const companiesCol = await getCompaniesCollection()
  const company = await companiesCol.findOne({ id: companyId })
  if (!company) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }

  const usersCol = await getUsersCollection()
  const users = await usersCol.find({ companyId }).toArray()
  let sessions = new Map<string, Array<{ sid: string; device: string; createdAt: string; lastSeenAt: string }>>()
  try { sessions = await listSessionsByUser(users.map((u) => u.id)) } catch { /* el panel muestra 0 */ }

  const list = users.map((u) => ({
    id: u.id,
    nombreCompleto: u.nombreCompleto,
    tipoDocumento: u.tipoDocumento,
    numeroDocumento: u.numeroDocumento,
    correo: u.correo,
    telefono: u.telefono,
    cargo: u.cargo,
    role: u.role,
    activa: u.activa ?? true,
    tienePassword: Boolean(u.passwordHash),
    // Límite de dispositivos: propio (null = el de la empresa) y el que aplica.
    maxSessions: typeof u.maxSessions === 'number' ? u.maxSessions : null,
    effectiveMaxSessions: resolveSessionLimit(u.maxSessions, company.maxSessionsPerUser),
    sessions: (sessions.get(u.id) ?? []).map(({ device, createdAt, lastSeenAt }) => ({ device, createdAt, lastSeenAt })),
    createdAt: u.createdAt,
  }))

  response.json(list)
})

// ── PATCH /api/root/companies/:companyId/users/:userId/status ───────────────
// Activa o desactiva un usuario de la empresa. Body: { activa: boolean }
// El usuario desactivado queda bloqueado en su siguiente petición.
rootRouter.patch('/companies/:companyId/users/:userId/status', async (request, response) => {
  const { companyId, userId } = request.params
  const { activa } = request.body as { activa?: boolean }
  if (typeof activa !== 'boolean') {
    response.status(400).json({ message: 'El campo "activa" (true/false) es requerido.' })
    return
  }
  const usersCol = await getUsersCollection()
  const user = await usersCol.findOne({ id: userId, companyId })
  if (!user) {
    response.status(404).json({ message: 'Empleado no encontrado en esta empresa.' })
    return
  }
  const activeAdmins = await usersCol.countDocuments({ companyId, role: 'admin', activa: { $ne: false } } as never)
  const check = checkStatusChange({ actor: 'root', target: user, activa, activeAdmins })
  if (!check.ok) {
    response.status(check.status).json({ message: check.message })
    return
  }
  await usersCol.updateOne({ id: userId }, { $set: { activa } })
  invalidateAccess({ userId })
  response.json({ message: `${user.nombreCompleto} ${activa ? 'activado' : 'desactivado'}.`, activa })
})

// ── Límite de dispositivos (sesiones a la vez) ─────────────────────────────
// PATCH /api/root/companies/:companyId/session-limit  Body: { maxSessionsPerUser: 0..20 } (0 = sin límite)
rootRouter.patch('/companies/:companyId/session-limit', async (request, response) => {
  const { companyId } = request.params
  const parsed = parseSessionLimit((request.body as { maxSessionsPerUser?: unknown } | undefined)?.maxSessionsPerUser, false)
  if (!parsed.ok) {
    response.status(400).json({ code: 'INVALID_SESSION_LIMIT', message: 'El límite debe ser un número entre 0 (sin límite) y 20.' })
    return
  }
  const companiesCol = await getCompaniesCollection()
  const result = await companiesCol.updateOne({ id: companyId }, { $set: { maxSessionsPerUser: parsed.value as number } })
  if (!result.matchedCount) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }
  invalidateAccess({ companyId })
  // Aplica el límite ya: cierra las sesiones más antiguas que sobren (usuarios sin límite propio).
  let closed = 0
  if ((parsed.value as number) > 0) {
    const users = await (await getUsersCollection()).find({ companyId, $or: [{ maxSessions: null }, { maxSessions: { $exists: false } }] } as never, { projection: { _id: 0, id: 1 } }).toArray()
    for (const u of users) { invalidateAccess({ userId: u.id }); closed += await enforceLimit(u.id, parsed.value as number) }
  }
  response.json({ maxSessionsPerUser: parsed.value, sessionsClosed: closed, message: parsed.value ? `Cada usuario podrá tener ${parsed.value} ${parsed.value === 1 ? 'dispositivo' : 'dispositivos'} a la vez.` : 'Sin límite de dispositivos.' })
})

// PATCH /api/root/companies/:companyId/users/:userId/session-limit  Body: { maxSessions: 0..20 | null } (null = el de la empresa)
rootRouter.patch('/companies/:companyId/users/:userId/session-limit', async (request, response) => {
  const { companyId, userId } = request.params
  const parsed = parseSessionLimit((request.body as { maxSessions?: unknown } | undefined)?.maxSessions, true)
  if (!parsed.ok) {
    response.status(400).json({ code: 'INVALID_SESSION_LIMIT', message: 'El límite debe ser un número entre 0 (sin límite) y 20, o vacío para usar el de la empresa.' })
    return
  }
  const usersCol = await getUsersCollection()
  const user = await usersCol.findOne({ id: userId, companyId })
  if (!user) {
    response.status(404).json({ message: 'Empleado no encontrado en esta empresa.' })
    return
  }
  if (parsed.value === null) await usersCol.updateOne({ id: userId }, { $unset: { maxSessions: '' } } as never)
  else await usersCol.updateOne({ id: userId }, { $set: { maxSessions: parsed.value } } as never)
  invalidateAccess({ userId })
  const company = await (await getCompaniesCollection()).findOne({ id: companyId }, { projection: { _id: 0, maxSessionsPerUser: 1 } })
  const effective = resolveSessionLimit(parsed.value, company?.maxSessionsPerUser)
  const closed = await enforceLimit(userId, effective)
  response.json({ maxSessions: parsed.value, effectiveMaxSessions: effective, sessionsClosed: closed })
})

// POST /api/root/companies/:companyId/users/:userId/sessions/close → cierra todas sus sesiones abiertas.
rootRouter.post('/companies/:companyId/users/:userId/sessions/close', async (request, response) => {
  const { companyId, userId } = request.params
  const user = await (await getUsersCollection()).findOne({ id: userId, companyId })
  if (!user) {
    response.status(404).json({ message: 'Empleado no encontrado en esta empresa.' })
    return
  }
  const closed = await closeUserSessions(userId)
  response.json({ sessionsClosed: closed, message: closed === 1 ? 'Se cerró 1 sesión.' : closed ? `Se cerraron ${closed} sesiones.` : 'No tenía sesiones abiertas.' })
})

// ── DELETE /api/root/companies/:companyId/users/:userId ─────────────────────
// Elimina un empleado de una empresa (contexto root).
rootRouter.delete('/companies/:companyId/users/:userId', async (request, response) => {
  const { companyId, userId } = request.params

  const usersCol = await getUsersCollection()
  const user = await usersCol.findOne({ id: userId, companyId })
  if (!user) {
    response.status(404).json({ message: 'Empleado no encontrado en esta empresa.' })
    return
  }

  await usersCol.deleteOne({ id: userId })
  invalidateAccess({ userId })
  response.json({ message: `Empleado ${user.nombreCompleto} eliminado.` })
})

// ── POST /api/root/companies/:companyId/users/:userId/reset-password ─────────
// Restaura/cambia la contraseña de acceso de un empleado (hash bcrypt).
// Body: { password: string }
rootRouter.post('/companies/:companyId/users/:userId/reset-password', async (request, response) => {
  const { companyId, userId } = request.params
  const { password } = request.body as { password?: string }

  if (!password || password.trim().length < 4) {
    response.status(400).json({ message: 'La contraseña debe tener al menos 4 caracteres.' })
    return
  }

  const usersCol = await getUsersCollection()
  const user = await usersCol.findOne({ id: userId, companyId })
  if (!user) {
    response.status(404).json({ message: 'Empleado no encontrado en esta empresa.' })
    return
  }

  const passwordHash = await hashPassword(password.trim())
  await usersCol.updateOne({ id: userId }, { $set: { passwordHash } })

  response.json({ message: `Contraseña actualizada para ${user.nombreCompleto}.` })
})

// ── DELETE /api/root/companies/:companyId ───────────────────────────────────
// Elimina una empresa y todos sus datos asociados en cascada (contexto root).
rootRouter.delete('/companies/:companyId', async (request, response) => {
  const { companyId } = request.params

  const companiesCol = await getCompaniesCollection()
  const company = await companiesCol.findOne({ id: companyId })
  if (!company) {
    response.status(404).json({ message: 'Empresa no encontrada.' })
    return
  }

  await deleteCompany(companyId)
  invalidateAccess({ companyId })
  response.json({ message: `Empresa ${company.nombre} y sus datos asociados fueron eliminados.` })
})

// ── Registro de Microfrontends (config por compañía) ────────────────────────
// Persiste en el backend del Host (turnos) el registro de MFEs y su
// configuración por compañía, para compartirlo entre usuarios/dispositivos.
// Cada producto mantiene su backend independiente; esto es solo el registro del
// portal. La config llega a cada MFE a través de la identidad del usuario.
const MFE_DOC_ID = 'registry'

// GET /api/root/mfe-config → { mfes: [...] }
rootRouter.get('/mfe-config', async (_request, response) => {
  try {
    const db = await getDb()
    const doc = await db.collection('mfe_config').findOne({ _id: MFE_DOC_ID as never })
    response.json({ mfes: (doc?.mfes as unknown[]) ?? [] })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    response.status(500).json({ message: 'Error al leer la configuración de microfrontends.', detail: message })
  }
})

// PUT /api/root/mfe-config  Body: { mfes: [...] }
rootRouter.put('/mfe-config', async (request, response) => {
  const { mfes } = request.body as { mfes?: unknown[] }
  if (!Array.isArray(mfes)) {
    response.status(400).json({ message: 'El cuerpo debe incluir un arreglo `mfes`.' })
    return
  }
  try {
    const db = await getDb()
    await db.collection('mfe_config').updateOne(
      { _id: MFE_DOC_ID as never },
      { $set: { mfes, updatedAt: new Date().toISOString() } },
      { upsert: true },
    )
    response.json({ message: 'Configuración de microfrontends guardada.', count: mfes.length })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    response.status(500).json({ message: 'Error al guardar la configuración de microfrontends.', detail: message })
  }
})

// ── Servidor en uso (preferido por los frontends) ──
// GET /api/root/server-routing → { preferred, updatedAt, updatedBy }
rootRouter.get('/server-routing', async (_request, response) => {
  try {
    response.json(await getServerRouting())
  } catch {
    response.status(500).json({ message: 'No se pudo leer el servidor en uso.' })
  }
})

// PUT /api/root/server-routing  Body: { preferred: 'primary' | 'fallback' }
rootRouter.put('/server-routing', async (request, response) => {
  const preferred = parsePreferred((request.body as { preferred?: unknown } | undefined)?.preferred)
  if (!preferred) {
    response.status(400).json({ message: 'El servidor debe ser "primary" o "fallback".', code: 'INVALID_SERVER' })
    return
  }
  try {
    const value = await setServerRouting(preferred, 'root')
    console.log(`[root] Servidor en uso cambiado a ${preferred}.`)
    response.json({ ...value, message: preferred === 'fallback' ? 'Las compañías usarán el servidor de respaldo.' : 'Las compañías usarán el servidor principal.' })
  } catch {
    response.status(500).json({ message: 'No se pudo guardar el servidor en uso.' })
  }
})
