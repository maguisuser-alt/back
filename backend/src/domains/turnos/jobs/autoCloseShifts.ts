/**
 * Job automático que se ejecuta periódicamente para:
 * 1. A la hora de fin: "no asistió" si no hubo entrada; cierre automático si hubo entrada sin salida
 *    (la salida real se puede marcar después, en el punto, hasta lateExitUntil)
 * 2. Auto-finalizar clases académicas vencidas
 * 3. Eliminar invitaciones expiradas (más de 1 hora)
 *
 * Usa consultas filtradas (no carga toda la base) para ahorrar RAM en el plan gratis.
 */
import { registerHorasTurno, updateClassSession, upsertStudentAttendance } from '../lib/database.js'
import { zonedTimeToMs } from '../lib/geo.js'
import { AWAITING_ARRIVAL, DEFAULT_LATE_EXIT_MINUTES, NO_SHOW_LOOKBACK_MS, endOfTurnAction } from '../lib/attendance-window.js'
import {
  getAcademicGroupsCollection,
  getClassSessionsCollection,
  getCompaniesCollection,
  getHorasTurnoCollection,
  getStudentAttendancesCollection,
  getTurnsCollection,
  getUserInvitationsCollection,
  getUsersCollection,
} from '../lib/mongodb.js'
import type { AttendanceRecord, ClassSession, Company, Turn, User } from '../types.js'

const DEFAULT_TIMEZONE = 'America/Bogota'

function buildAutoCheckOut(turn: Turn, endMs: number): AttendanceRecord {
  const iso = new Date(endMs).toISOString()
  return {
    action: 'salida',
    markedAt: iso,
    method: 'auto',
    credentialId: 'system',
    locationCheck: {
      latitude: 0,
      longitude: 0,
      distanceMeters: 0,
      allowedRadiusMeters: 0,
      withinRange: true,
      locationId: turn.locationId ?? '',
      locationNombre: turn.locationNombre,
      verifiedAt: iso,
    },
  }
}

/** Supervisores no necesitan aprobación. */
function isSupervisorUser(user: User | undefined): boolean {
  return user?.role === 'supervisor'
    || (user?.role !== 'admin' && Boolean(user?.cargo?.toLowerCase().includes('supervisor')))
}

/**
 * Registra las horas trabajadas del turno con la configuración de la empresa.
 * Con `replace` borra antes el registro de la salida automática (al marcar la salida real después del cierre).
 */
export async function registerTurnHours(turn: Turn, company: Company | undefined, user: User | undefined, opts: { replace?: boolean } = {}) {
  const settings = company?.settings
  if (opts.replace) {
    await (await getHorasTurnoCollection()).deleteMany({ turnId: turn.id, metodoSalida: 'auto' } as any)
  }
  return registerHorasTurno({
    turn,
    userName: user?.nombreCompleto ?? turn.assignedToUserName ?? '',
    cargo: user?.cargo ?? '',
    locationNombre: turn.locationNombre,
    valorHora: settings?.billingRateDefault,
    recargoDominical: settings?.recargoDominical,
    recargoFestivo: settings?.recargoFestivo,
    recargoNocturno: settings?.recargoNocturno,
    jornadaOrdinaria: settings?.jornadaOrdinaria,
    nocturnoInicioHora: settings?.nocturnoInicioHora,
    nocturnoFinHora: settings?.nocturnoFinHora,
    timezone: settings?.timezone || DEFAULT_TIMEZONE,
  })
}

export async function runAutoCloseShifts() {
  const now = Date.now()
  let closedCount = 0
  let noShowCount = 0

  const [turnsCol, usersCol, companiesCol] = await Promise.all([
    getTurnsCollection(), getUsersCollection(), getCompaniesCollection(),
  ])

  // ── Turnos que pueden haber terminado: abiertos (entrada sin salida) o esperando al trabajador ──
  // Los que esperan al trabajador solo de los últimos días (no se reescribe el historial viejo).
  const minFecha = new Date(now - NO_SHOW_LOOKBACK_MS - 2 * 86_400_000).toISOString().slice(0, 10)
  const candidates = (await turnsCol
    .find({
      estado: { $in: [...AWAITING_ARRIVAL, 'en_proceso'] },
      'attendance.checkOut': null, // null también coincide con campo ausente
      horaFin: { $exists: true, $ne: '' },
      $or: [
        { 'attendance.checkIn': { $exists: true, $ne: null } },
        { fecha: { $gte: minFecha } },
      ],
    } as any)
    .project({ _id: 0 })
    .toArray()) as unknown as Turn[]

  if (candidates.length > 0) {
    const companyIds = [...new Set(candidates.map((t) => t.companyId))]
    const userIds = [...new Set(candidates.map((t) => t.assignedToUserId).filter(Boolean) as string[])]
    const [companies, users] = await Promise.all([
      companiesCol.find({ id: { $in: companyIds } } as any).project({ _id: 0 }).toArray() as unknown as Promise<Company[]>,
      usersCol.find({ id: { $in: userIds } } as any).project({ _id: 0 }).toArray() as unknown as Promise<User[]>,
    ])
    const companyById = new Map(companies.map((c) => [c.id, c]))
    const userById = new Map(users.map((u) => [u.id, u]))

    for (const turn of candidates) {
      const company = companyById.get(turn.companyId)
      const settings = company?.settings
      const timezone = settings?.timezone || DEFAULT_TIMEZONE
      const action = endOfTurnAction(turn, timezone, now)
      if (!action) continue
      const nowIso = new Date().toISOString()

      if (action.kind === 'no_asistio') {
        // Escritura condicional: si el trabajador marcó entrada justo ahora, no se toca.
        const res = await turnsCol.updateOne(
          { id: turn.id, estado: turn.estado, 'attendance.checkIn': null } as any,
          { $set: { estado: 'no_asistio', noShowAt: nowIso, noShowReason: action.reason, updatedAt: nowIso } } as any,
        )
        if (res.modifiedCount === 1) noShowCount++
        continue
      }

      // Cierre automático a la hora de fin; la salida real se puede marcar después, en el punto.
      const graceMinutes = settings?.autoCloseGraceMinutes ?? DEFAULT_LATE_EXIT_MINUTES
      const assignedUser = userById.get(turn.assignedToUserId ?? '')
      const checkOut = buildAutoCheckOut(turn, action.endMs)
      const estado = (turn.confirmedAt || isSupervisorUser(assignedUser)) ? 'finalizado' : 'no_aprobado'
      const autoClosedAt = nowIso
      const lateExitUntil = new Date(action.endMs + Math.max(0, graceMinutes) * 60_000).toISOString()
      const res = await turnsCol.updateOne(
        { id: turn.id, 'attendance.checkOut': null } as any,
        { $set: { 'attendance.checkOut': checkOut, 'attendance.autoClosedAt': autoClosedAt, 'attendance.lateExitUntil': lateExitUntil, estado, updatedAt: nowIso } } as any,
      )
      if (res.modifiedCount !== 1) continue // otro servidor ya lo cerró, o el trabajador marcó salida
      turn.attendance = { ...turn.attendance, checkOut, autoClosedAt, lateExitUntil }
      turn.estado = estado
      turn.updatedAt = nowIso
      await registerTurnHours(turn, company, assignedUser)
      closedCount++
    }
  }

  if (closedCount > 0) console.log(`[auto-close] ${closedCount} turno(s) cerrado(s) a la hora de fin.`)
  if (noShowCount > 0) console.log(`[auto-close] ${noShowCount} turno(s) marcado(s) como "no asistió".`)

  // ── Auto-finalizar clases académicas cuya hora de fin ya pasó ──
  let clasesFinalizadas = 0
  const [sessionsCol, groupsCol, attendancesCol] = await Promise.all([
    getClassSessionsCollection(), getAcademicGroupsCollection(), getStudentAttendancesCollection(),
  ])
  const pendingSessions = (await sessionsCol
    .find({ estado: { $in: ['programada', 'en_curso'] } } as any)
    .project({ _id: 0 })
    .toArray()) as unknown as ClassSession[]

  if (pendingSessions.length > 0) {
    const sessionCompanyIds = [...new Set(pendingSessions.map((s) => s.companyId))]
    const sessionCompanies = (await companiesCol
      .find({ id: { $in: sessionCompanyIds } } as any)
      .project({ _id: 0, id: 1, 'settings.timezone': 1 })
      .toArray()) as unknown as Company[]
    const tzByCompany = new Map(sessionCompanies.map((c) => [c.id, c.settings?.timezone || DEFAULT_TIMEZONE]))

    for (const session of pendingSessions) {
      if (!session.fecha || !session.horaFin) continue
      const tz = tzByCompany.get(session.companyId) ?? DEFAULT_TIMEZONE
      const endMs = zonedTimeToMs(session.fecha, session.horaFin, tz)
      if (Number.isNaN(endMs) || now < endMs) continue

      session.estado = 'finalizada'
      session.updatedAt = new Date().toISOString()
      await updateClassSession(session)
      clasesFinalizadas++

      // Marcar ausentes a los alumnos del grupo sin asistencia registrada.
      const grupo = (await groupsCol.findOne({ id: session.academicGroupId, companyId: session.companyId } as any)) as any
      const studentIds: string[] = grupo?.estudianteUserIds ?? []
      if (studentIds.length === 0) continue

      const [existing, alumnos] = await Promise.all([
        attendancesCol.find({ sessionId: session.id } as any).project({ estudianteUserId: 1 }).toArray(),
        usersCol.find({ id: { $in: studentIds } } as any).project({ _id: 0, id: 1, nombreCompleto: 1 }).toArray() as unknown as Promise<User[]>,
      ])
      const yaTienen = new Set(existing.map((a: any) => a.estudianteUserId))
      const nombreById = new Map(alumnos.map((u) => [u.id, u.nombreCompleto]))

      for (const uid of studentIds) {
        if (yaTienen.has(uid)) continue
        const nombre = nombreById.get(uid)
        if (!nombre) continue
        await upsertStudentAttendance(
          { sessionId: session.id, estudianteUserId: uid },
          {
            companyId: session.companyId,
            sessionId: session.id,
            academicGroupId: session.academicGroupId,
            subjectId: session.subjectId,
            fecha: session.fecha,
            estudianteUserId: uid,
            estudianteNombre: nombre,
            estado: 'ausente',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        )
      }
    }
  }
  if (clasesFinalizadas > 0) {
    console.log(`[auto-close] ${clasesFinalizadas} clase(s) académica(s) finalizada(s) automáticamente.`)
  }

  // ── Eliminar invitaciones expiradas (pendientes que ya pasaron de 1 hora)
  try {
    const invCol = await getUserInvitationsCollection()
    const deleteResult = await invCol.deleteMany({
      status: 'pendiente',
      expiresAt: { $lt: new Date().toISOString() },
    })
    if (deleteResult.deletedCount > 0) {
      console.log(`[auto-close] ${deleteResult.deletedCount} invitación(es) expirada(s) eliminada(s).`)
    }
  } catch (err) {
    // No bloquea el job si falla la limpieza
    console.warn('[auto-close] Error limpiando invitaciones:', err)
  }
}
