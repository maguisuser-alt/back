import { Router } from 'express'
import { resolveCompanyIdForUser } from '../lib/access.js'
import { createTurn, deleteTurn, readDatabase, updateTurn } from '../lib/database.js'
import { getHorasTurnoCollection, getLocationsCollection, getTurnsCollection, getUsersCollection } from '../lib/mongodb.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import type { Turn, TurnStatus, User } from '../types.js'
import { cancelPendingRequestForTurn, purgeRequestTokens } from '../lib/turn-requests.js'
import { applyTurnStatusChange, syncRequestAfterStatus } from '../lib/turn-status.js'
import { mongoTurnRequestRepo } from '../lib/turn-requests-mongo.js'
import { computeConfirmDeadline, parseConfirmMinutes } from '../lib/attendance-window.js'

export const turnsRouter = Router()

/** Usuario actual (solo los campos necesarios) con una consulta puntual. */
async function getCurrentUserDoc(userId: string): Promise<Pick<User, 'id' | 'companyId' | 'cargo'> | null> {
  return (await (await getUsersCollection()).findOne(
    { id: userId } as any,
    { projection: { _id: 0, id: 1, companyId: 1, cargo: 1 } },
  )) as Pick<User, 'id' | 'companyId' | 'cargo'> | null
}

/** Calcula el deadline de confirmación: hora del turno - N horas (default 4). */
function buildConfirmedDeadline(fecha: string, hora: string, hoursLimit = 4): string {
  const turnStart = new Date(`${fecha}T${hora}:00`)
  const deadline = new Date(turnStart.getTime() - hoursLimit * 60 * 60 * 1000)
  return deadline.toISOString()
}

/** Recalcula el plazo: los turnos nuevos con la zona de la empresa; los viejos, como antes (informativo). */
function recomputeDeadline(db: { companies: Array<{ id: string; settings?: { timezone?: string } }> }, turn: Turn): string | undefined {
  if (!turn.confirmMinutesBefore) return buildConfirmedDeadline(turn.fecha, turn.hora, turn.confirmHoursLimit ?? 4)
  const tz = db.companies.find((c) => c.id === turn.companyId)?.settings?.timezone || 'America/Bogota'
  return computeConfirmDeadline(turn.fecha, turn.hora, tz, turn.confirmMinutesBefore, Date.now())
}

turnsRouter.use(requireAuth)

turnsRouter.get('/', async (request, response) => {
  const { fecha, estado, assignedToUserId, locationId } = request.query
  const role = request.authUser!.role
  const userId = request.authUser!.userId
  const currentUser = await getCurrentUserDoc(userId)
  const companyId = currentUser?.companyId ?? ''
  if (!companyId) { response.json([]); return }

  // Detecta supervisor por rol exacto O por cargo que contenga "supervisor"
  const isSupervisor = role === 'supervisor'
    || (role !== 'admin' && currentUser?.cargo?.toLowerCase().includes('supervisor'))

  // Los filtros se aplican en Mongo (no se carga toda la base en memoria)
  const filter: Record<string, unknown> = { companyId }

  // Operativo puro (sin cargo supervisor): solo sus propios turnos.
  // Supervisor y admin ven todos los de la empresa (el front filtra según contexto).
  if (!isSupervisor && role === 'operativo') filter.assignedToUserId = userId

  if (typeof fecha === 'string' && fecha) filter.fecha = fecha
  if (typeof estado === 'string' && estado) filter.estado = estado
  if (typeof locationId === 'string' && locationId) filter.locationId = locationId
  if (typeof assignedToUserId === 'string' && assignedToUserId) {
    // Un operativo no puede ver turnos de otros aunque lo pida por query
    if (filter.assignedToUserId && filter.assignedToUserId !== assignedToUserId) { response.json([]); return }
    filter.assignedToUserId = assignedToUserId
  }

  const turns = (await (await getTurnsCollection()).find(filter as any).project({ _id: 0 }).toArray()) as unknown as Turn[]

  // Enriquece solo con los usuarios y ubicaciones que realmente aparecen en estos turnos
  const needUserIds = [...new Set(turns.filter((t) => !t.assignedToUserName && t.assignedToUserId).map((t) => t.assignedToUserId as string))]
  const needLocIds = [...new Set(turns.filter((t) => !t.locationNombre && t.locationId).map((t) => t.locationId as string))]
  const [users, locations] = await Promise.all([
    needUserIds.length
      ? ((await getUsersCollection()).find({ id: { $in: needUserIds } } as any).project({ _id: 0, id: 1, nombreCompleto: 1 }).toArray() as unknown as Promise<Array<Pick<User, 'id' | 'nombreCompleto'>>>)
      : Promise.resolve([]),
    needLocIds.length
      ? ((await getLocationsCollection()).find({ id: { $in: needLocIds } } as any).project({ _id: 0, id: 1, nombre: 1 }).toArray() as unknown as Promise<Array<{ id: string; nombre: string }>>)
      : Promise.resolve([]),
  ])
  const usersById = new Map(users.map((u) => [u.id, u]))
  const locationsById = new Map(locations.map((l) => [l.id, l]))
  const enriched = turns.map((t) => ({
    ...t,
    assignedToUserName: t.assignedToUserName ?? (t.assignedToUserId ? usersById.get(t.assignedToUserId)?.nombreCompleto : undefined),
    locationNombre: t.locationNombre ?? (t.locationId ? locationsById.get(t.locationId)?.nombre : undefined),
  }))

  response.json(enriched)
})

turnsRouter.post('/', async (request, response) => {
  const { titulo, descripcion, fecha, hora, horaFin, assignedToUserId, locationId, confirmHoursLimit, confirmMinutesBefore } = request.body ?? {}

  if (!titulo || !fecha || !hora || !assignedToUserId || !locationId) {
    response
      .status(400)
      .json({ message: 'Titulo, fecha, hora, trabajador y ubicacion son requeridos.' })
    return
  }

  // Plazo para confirmar: minutos antes del inicio (se envía en la citación y se exige).
  const confirmMinutes = parseConfirmMinutes({ confirmMinutesBefore, confirmHoursLimit })
  if (confirmMinutes === null) {
    response.status(400).json({ code: 'INVALID_CONFIRM_LIMIT', message: 'El plazo para confirmar debe estar entre 15 minutos y 24 horas antes del turno.' })
    return
  }

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const timezone = db.companies.find((c) => c.id === companyId)?.settings?.timezone || 'America/Bogota'
  const assignedUser = db.users.find(
    (user) =>
      user.id === assignedToUserId &&
      user.companyId === companyId &&
      (user.role === 'operativo' || user.role === 'supervisor'),
  )
  const location = db.locations.find(
    (item) =>
      item.id === locationId &&
      item.companyId === companyId,
  )

  if (!assignedUser) {
    response.status(404).json({ message: 'El trabajador no existe o no pertenece a esta empresa.' })
    return
  }

  if (!location) {
    response.status(404).json({ message: 'La ubicacion seleccionada no existe.' })
    return
  }

  // Validate: worker must not already have an active turn on the same date
  const conflict = db.turns.find(
    (t) =>
      t.assignedToUserId === assignedToUserId &&
      t.fecha === fecha &&
      t.companyId === companyId &&
      t.estado !== 'finalizado' && t.estado !== 'no_asistio',
  )

  if (conflict) {
    response.status(409).json({
      message: `${assignedUser.nombreCompleto} ya tiene un turno asignado para el ${fecha} (${conflict.titulo}). Finaliza ese turno antes de crear uno nuevo.`,
    })
    return
  }

  const turn = await createTurn({
    companyId,
    titulo,
    descripcion,
    fecha,
    hora,
    horaFin,
    estado: 'asignado',
    creadoPorUserId: request.authUser!.userId,
    assignedToUserId,
    assignedToUserName: assignedUser.nombreCompleto,
    locationId,
    locationNombre: location.nombre,
    confirmedDeadline: computeConfirmDeadline(String(fecha), String(hora), timezone, confirmMinutes, Date.now()),
    confirmMinutesBefore: confirmMinutes,
    confirmHoursLimit: Math.max(1, Math.round(confirmMinutes / 60)),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })

  response.status(201).json(turn)
})

/**
 * PATCH /turns/:turnId — Editar datos del turno (fecha, hora, ubicación)
 */
turnsRouter.patch('/:turnId', async (request, response) => {
  const { turnId } = request.params
  const { fecha, hora, horaFin, locationId, locationNombre, descripcion } = request.body ?? {}

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const turn = db.turns.find(
    (item) => item.id === turnId && item.companyId === companyId,
  )

  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }
  const previousFecha = turn.fecha
  const previousHora = turn.hora

  // No permite editar turnos ya finalizados
  if (turn.estado === 'finalizado') {
    response.status(409).json({ message: 'No se puede editar un turno finalizado.' })
    return
  }

  if (fecha) turn.fecha = fecha
  if (hora) turn.hora = hora
  if (horaFin !== undefined) turn.horaFin = horaFin || undefined
  if (locationId) {
    const location = db.locations.find((l) => l.id === locationId && l.companyId === companyId)
    if (location) {
      turn.locationId = locationId
      turn.locationNombre = location.nombre
      turn.titulo = location.nombre  // Título auto se actualiza con ubicación
    }
  }
  if (locationNombre) turn.locationNombre = locationNombre
  if (descripcion !== undefined) turn.descripcion = descripcion

  // Recalcula deadline si cambió la fecha u hora
  if (fecha || hora) turn.confirmedDeadline = recomputeDeadline(db, turn)

  turn.updatedAt = new Date().toISOString()
  // Si cambió el horario, el recordatorio de WhatsApp debe reenviarse con la hora nueva
  const horarioCambio = Boolean(fecha || hora)
  if (horarioCambio) delete turn.reminderSentAt
  await updateTurn(turn)
  if (horarioCambio) {
    await (await getTurnsCollection()).updateOne({ id: turn.id } as any, { $unset: { reminderSentAt: '' } } as any)
  }
  // Si cambió de verdad la fecha u hora, la solicitud vigente deja de valer.
  if (turn.request && (turn.fecha !== previousFecha || turn.hora !== previousHora)) {
    const cancelled = await cancelPendingRequestForTurn(mongoTurnRequestRepo, {
      turnId: turn.id, companyId, reason: 'horario_cambiado', byUserId: request.authUser!.userId,
    })
    if (cancelled?.request) turn.request = cancelled.request
  }

  response.json(turn)
})

turnsRouter.patch('/:turnId/assign', async (request, response) => {
  const { turnId } = request.params
  const { assignedToUserId } = request.body ?? {}

  if (!assignedToUserId) {
    response.status(400).json({ message: 'El usuario operativo es requerido.' })
    return
  }

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const turn = db.turns.find(
    (item) => item.id === turnId && item.companyId === companyId,
  )

  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  const operativo = db.users.find(
    (user) =>
      user.id === assignedToUserId &&
      user.companyId === companyId &&
      user.role === 'operativo',
  )

  if (!operativo) {
    response.status(404).json({ message: 'Usuario operativo no encontrado.' })
    return
  }

  const assigneeChanged = turn.assignedToUserId !== assignedToUserId
  turn.assignedToUserId = assignedToUserId
  turn.assignedToUserName = operativo.nombreCompleto  // H10: antes quedaba el nombre del asignado anterior (o vacío)
  turn.estado = 'asignado'
  turn.updatedAt = new Date().toISOString()
  await updateTurn(turn)
  if (assigneeChanged && turn.request) {
    const cancelled = await cancelPendingRequestForTurn(mongoTurnRequestRepo, {
      turnId: turn.id, companyId, reason: 'reasignado', byUserId: request.authUser!.userId,
    })
    if (cancelled?.request) turn.request = cancelled.request
  }

  response.json(turn)
})

turnsRouter.patch('/:turnId/status', async (request, response) => {
  const { turnId } = request.params
  const { estado, rejectionReason, novedad } = request.body as { 
    estado?: TurnStatus
    rejectionReason?: string
    novedad?: string  // Reporte de novedad opcional al confirmar
  }

  if (!estado) {
    response.status(400).json({ message: 'El estado es requerido.' })
    return
  }

  const allowedStatus: TurnStatus[] = [
    'pendiente',
    'asignado',
    'en_proceso',
    'finalizado',
    'confirmado',
    'rechazado',
    'no_aprobado',
    'no_asistio',
  ]

  if (!allowedStatus.includes(estado)) {
    response.status(400).json({ message: 'Estado de turno no valido.' })
    return
  }

  // Rechazo requiere motivo escrito
  if (estado === 'rechazado' && (!rejectionReason || !rejectionReason.trim())) {
    response.status(400).json({ message: 'Debes indicar el motivo del rechazo.' })
    return
  }

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const turn = db.turns.find(
    (item) => item.id === turnId && item.companyId === companyId,
  )

  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  const role = request.authUser!.role
  const isSupervisorByRole = role === 'supervisor'
    || (role !== 'admin' && currentUser?.cargo?.toLowerCase().includes('supervisor'))

  // Check if user has approval permissions
  const position = currentUser?.positionId
    ? db.positions.find((p) => p.id === currentUser.positionId)
    : undefined
  const userModules = position?.permissions ?? []
  const canApprove = isSupervisorByRole || role === 'admin'
    || userModules.includes('geolocalizacion' as any)
    || userModules.includes('configuracion' as any)

  // Autorización (§5.3) y cambio de estado: ver lib/turn-status.ts.
  const change = applyTurnStatusChange({
    turn,
    estado,
    rejectionReason,
    novedad,
    actor: { id: request.authUser!.userId, nombreCompleto: currentUser?.nombreCompleto },
    isManager: Boolean(canApprove),
  })
  if (!change.ok) {
    response.status(change.status).json({ code: change.code, message: change.message })
    return
  }

  await updateTurn(turn)

  // Sincroniza la solicitud de turno (si la hay) con la respuesta.
  if (turn.request) {
    try {
      const synced = await syncRequestAfterStatus(mongoTurnRequestRepo, {
        turn, previousEstado: change.previousEstado, estado, decision: change.decision, rejectionReason,
        actor: { id: request.authUser!.userId, nombreCompleto: currentUser?.nombreCompleto },
      })
      if (synced) turn.request = synced
    } catch (error) {
      console.warn('[turnos] No se pudo sincronizar la solicitud del turno:', error instanceof Error ? error.message : 'error')
    }
  }

  response.json(turn)
})

/**
 * POST /turns/:turnId/novedades
 * Permite al supervisor agregar un reporte de novedad durante el turno.
 */
turnsRouter.post('/:turnId/novedades', async (request, response) => {
  const { turnId } = request.params
  const { descripcion, tipo } = request.body as { descripcion?: string; tipo?: string }

  if (!descripcion || !descripcion.trim()) {
    response.status(400).json({ message: 'La descripción de la novedad es requerida.' })
    return
  }

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const role = request.authUser!.role

  const isSupervisorByRole = role === 'supervisor' || role === 'admin'
    || (currentUser?.cargo?.toLowerCase().includes('supervisor'))

  if (!isSupervisorByRole) {
    response.status(403).json({ message: 'Solo supervisores y administradores pueden reportar novedades.' })
    return
  }

  const turn = db.turns.find(
    (item) => item.id === turnId && item.companyId === companyId,
  )

  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  const validTipos = ['ingreso', 'durante', 'salida', 'rechazo'] as const
  const tipoNovedad = validTipos.includes(tipo as any) ? (tipo as typeof validTipos[number]) : 'durante'

  const novedad = {
    id: `nov-${Date.now()}`,
    tipo: tipoNovedad,
    descripcion: descripcion.trim(),
    reportadoPor: request.authUser!.userId,
    reportadoPorNombre: currentUser?.nombreCompleto,
    createdAt: new Date().toISOString(),
  }

  turn.novedades = [...(turn.novedades ?? []), novedad]
  turn.updatedAt = new Date().toISOString()
  await updateTurn(turn)

  response.json({ message: 'Novedad registrada.', novedad, turn })
})

/**
 * GET /turns/:turnId/available-workers
 * Devuelve empleados operativos sin turno activo en la misma fecha del turno.
 */
turnsRouter.get('/:turnId/available-workers', async (request, response) => {
  const { turnId } = request.params
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)

  const turn = db.turns.find((t) => t.id === turnId && t.companyId === companyId)
  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  // Empleados con turno activo ese día
  const busyWorkerIds = new Set(
    db.turns
      .filter((t) => t.companyId === companyId && t.fecha === turn.fecha && t.estado !== 'finalizado' && t.estado !== 'no_asistio' && t.estado !== 'rechazado')
      .map((t) => t.assignedToUserId)
      .filter(Boolean)
  )

  const available = db.users.filter(
    (u) => u.companyId === companyId && u.role === 'operativo' && u.activa && !busyWorkerIds.has(u.id)
  )

  response.json(available.map((u) => ({ id: u.id, nombreCompleto: u.nombreCompleto, cargo: u.cargo })))
})

/**
 * PATCH /turns/:turnId/reassign
 * Rechaza el turno del empleado actual y lo reasigna a otro disponible.
 */
turnsRouter.patch('/:turnId/reassign', async (request, response) => {
  const { turnId } = request.params
  const { newUserId } = request.body as { newUserId?: string }

  if (!newUserId) {
    response.status(400).json({ message: 'El nuevo empleado es requerido.' })
    return
  }

  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)

  const turn = db.turns.find((t) => t.id === turnId && t.companyId === companyId)
  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  const newWorker = db.users.find((u) => u.id === newUserId && u.companyId === companyId && u.role === 'operativo')
  if (!newWorker) {
    response.status(404).json({ message: 'El empleado seleccionado no existe.' })
    return
  }

  // Verifica que el nuevo empleado no tenga turno ese día
  const conflict = db.turns.find(
    (t) => t.assignedToUserId === newUserId && t.fecha === turn.fecha && t.estado !== 'finalizado' && t.estado !== 'no_asistio' && t.estado !== 'rechazado' && t.id !== turnId
  )
  if (conflict) {
    response.status(409).json({ message: `${newWorker.nombreCompleto} ya tiene un turno asignado para ese día.` })
    return
  }

  const previousAssignee = turn.assignedToUserId
  turn.assignedToUserId  = newWorker.id
  turn.assignedToUserName = newWorker.nombreCompleto
  turn.estado    = 'asignado'
  turn.confirmedDeadline = recomputeDeadline(db, turn)
  turn.updatedAt = new Date().toISOString()

  await updateTurn(turn)
  if (turn.request && previousAssignee !== newWorker.id) {
    const cancelled = await cancelPendingRequestForTurn(mongoTurnRequestRepo, {
      turnId: turn.id, companyId, reason: 'reasignado', byUserId: request.authUser!.userId,
    })
    if (cancelled?.request) turn.request = cancelled.request
  }
  response.json(turn)
})

turnsRouter.delete('/:turnId', async (request, response) => {
  const turnId = String(request.params.turnId)

  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)
  const turn = db.turns.find(
    (item) => item.id === turnId && item.companyId === companyId,
  )

  if (!turn) {
    response.status(404).json({ message: 'Turno no encontrado.' })
    return
  }

  // Prevent deleting a turn that already has attendance registered
  if (turn.attendance?.checkIn) {
    response.status(409).json({
      message: 'No se puede eliminar un turno con asistencia ya registrada.',
    })
    return
  }

  await purgeRequestTokens(mongoTurnRequestRepo, turn)
  await deleteTurn(turnId)
  response.status(204).send()
})

/**
 * GET /turns/hours-history
 * Devuelve el historial de horas trabajadas (horasTurno) de la empresa.
 * Query params: from (fecha inicio), to (fecha fin), userId (opcional)
 */
turnsRouter.get('/hours-history', requireRole(['admin', 'supervisor']), async (request, response) => {
  const { from, to, userId } = request.query as { from?: string; to?: string; userId?: string }

  // Solo se necesita la empresa del usuario: consulta puntual en vez de cargar toda la base
  const currentUser = await getCurrentUserDoc(request.authUser!.userId)
  const companyId = currentUser?.companyId ?? ''

  const col = await getHorasTurnoCollection()

  // Build filter
  const filter: Record<string, unknown> = { companyId }
  if (from || to) {
    filter.fecha = {}
    if (from) (filter.fecha as Record<string, string>).$gte = from
    if (to) (filter.fecha as Record<string, string>).$lte = to
  }
  if (userId) filter.userId = userId

  const records = await col.find(filter).project({ _id: 0 }).sort({ fecha: -1 }).limit(500).toArray()

  // Summary
  const totalHoras = records.reduce((s, r) => s + (r.horasTrabajadas ?? 0), 0)
  const totalOrdinarias = records.reduce((s, r) => s + (r.horasOrdinarias ?? 0), 0)
  const totalDominicales = records.reduce((s, r) => s + (r.horasDominicales ?? 0), 0)
  const totalFestivas = records.reduce((s, r) => s + (r.horasFestivas ?? 0), 0)
  // Los registros anteriores a esta versión no traen estos campos: cuentan como 0
  const totalNocturnas = records.reduce((s, r) => s + (r.horasNocturnas ?? 0), 0)
  const totalExtra = records.reduce((s, r) => s + (r.horasExtra ?? 0), 0)
  const round2 = (n: number) => Math.round(n * 100) / 100

  response.json({
    records,
    summary: {
      total: records.length,
      totalHoras: round2(totalHoras),
      totalOrdinarias: round2(totalOrdinarias),
      totalDominicales: round2(totalDominicales),
      totalFestivas: round2(totalFestivas),
      totalNocturnas: round2(totalNocturnas),
      totalExtra: round2(totalExtra),
    },
  })
})

/**
 * GET /turns/my-hours
 * Devuelve las horas trabajadas del usuario autenticado (empleado puede ver las suyas).
 * Query: from, to (opcional)
 */
turnsRouter.get('/my-hours', async (request, response) => {
  const { from, to } = request.query as { from?: string; to?: string }
  const userId = request.authUser!.userId

  const col = await getHorasTurnoCollection()
  const filter: Record<string, unknown> = { userId }
  if (from || to) {
    filter.fecha = {}
    if (from) (filter.fecha as Record<string, string>).$gte = from
    if (to) (filter.fecha as Record<string, string>).$lte = to
  }

  const records = await col.find(filter).project({ _id: 0 }).sort({ fecha: -1 }).limit(100).toArray()

  const totalHoras = records.reduce((s, r) => s + (r.horasTrabajadas ?? 0), 0)
  response.json({
    records,
    summary: {
      total: records.length,
      totalHoras: Math.round(totalHoras * 100) / 100,
    },
  })
})

/**
 * GET /turns/rejected-report
 * Devuelve todos los turnos rechazados con sus motivos y novedades.
 */
turnsRouter.get('/rejected-report', requireRole(['admin', 'supervisor']), async (request, response) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)

  const rejected = db.turns
    .filter((t) => t.companyId === companyId && t.estado === 'rechazado')
    .sort((a, b) => b.fecha.localeCompare(a.fecha))
    .map((t) => ({
      id: t.id,
      titulo: t.titulo,
      fecha: t.fecha,
      hora: t.hora,
      horaFin: t.horaFin,
      assignedToUserName: t.assignedToUserName,
      assignedToUserId: t.assignedToUserId,
      locationNombre: t.locationNombre,
      rejectionReason: t.rejectionReason,
      novedades: t.novedades ?? [],
      updatedAt: t.updatedAt,
    }))

  response.json({ total: rejected.length, rejected })
})
