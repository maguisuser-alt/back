/**
 * B1 — Lecturas acotadas para las rutas calientes (sin `readDatabase()`).
 *
 * `readDatabase()` trae TODAS las colecciones de TODAS las instituciones en cada
 * petición. Estas funciones leen solo lo necesario, con índices existentes.
 *
 * REGLA: los usuarios leídos aquí son `UserLite` (proyección parcial). Es un tipo
 * distinto de `User` a propósito: así TypeScript impide pasarlo a `updateUser()`,
 * que hace `$set` del objeto completo y, como el cliente de Mongo no usa
 * `ignoreUndefined`, escribiría `null` en los campos que no se leyeron.
 */
import type { AcademicGroup, AsistenciaAlerta, ClassSession, Company, InstructorAttendance, Justificacion, StudentAttendance, Subject, User } from '../types.js'
import {
  getAcademicGroupsCollection,
  getAsistenciaAlertasCollection,
  getClassSessionsCollection,
  getCompaniesCollection,
  getInstructorAttendancesCollection,
  getJustificacionesCollection,
  getSubjectsCollection,
  getStudentAttendancesCollection,
  getUsersCollection,
} from './mongodb.js'

export type UserLite = Readonly<Pick<User, 'id' | 'companyId' | 'nombreCompleto' | 'role' | 'activa'>> & {
  readonly numeroDocumento?: string
  readonly correo?: string
  readonly telefono?: string
  readonly estudiante?: Readonly<Pick<NonNullable<User['estudiante']>, 'codigo' | 'acudiente' | 'fechaNacimiento'>>
  /** Marca de tipo: impide usar un UserLite donde se espera un User. */
  readonly __lite: true
}

const USER_LITE_PROJECTION = {
  _id: 0, id: 1, companyId: 1, nombreCompleto: 1, role: 1, activa: 1, numeroDocumento: 1, correo: 1, telefono: 1,
  'estudiante.codigo': 1, 'estudiante.acudiente': 1, 'estudiante.fechaNacimiento': 1,
} as const

export async function findUserLite(id: string): Promise<UserLite | null> {
  const col = await getUsersCollection()
  return (await col.findOne({ id }, { projection: USER_LITE_PROJECTION })) as unknown as UserLite | null
}

export async function listUsersLite(companyId: string, ids: string[]): Promise<UserLite[]> {
  if (!ids.length) return []
  const col = await getUsersCollection()
  return (await col.find({ companyId, id: { $in: ids } }, { projection: USER_LITE_PROJECTION }).toArray()) as unknown as UserLite[]
}

/** Personas de la institución con lo justo para detectar duplicados al importar. */
export async function listCompanyIdentities(companyId: string): Promise<Array<{ id: string; numeroDocumento?: string; correo?: string; role: string }>> {
  const col = await getUsersCollection()
  return (await col.find({ companyId }, { projection: { _id: 0, id: 1, numeroDocumento: 1, correo: 1, role: 1 } }).toArray()) as never
}

export async function findCompany(id: string): Promise<Company | null> {
  if (!id) return null
  const col = await getCompaniesCollection()
  return (await col.findOne({ id }, { projection: { _id: 0 } })) as Company | null
}

export async function findSession(id: string, companyId: string): Promise<ClassSession | null> {
  const col = await getClassSessionsCollection()
  return (await col.findOne({ id, companyId }, { projection: { _id: 0 } })) as ClassSession | null
}

export async function listSessionsByIds(companyId: string, ids: string[]): Promise<ClassSession[]> {
  if (!ids.length) return []
  const col = await getClassSessionsCollection()
  return (await col.find({ companyId, id: { $in: ids } }, { projection: { _id: 0 } }).toArray()) as ClassSession[]
}

export async function findGroup(id: string, companyId: string): Promise<AcademicGroup | null> {
  if (!id) return null
  const col = await getAcademicGroupsCollection()
  return (await col.findOne({ id, companyId }, { projection: { _id: 0 } })) as AcademicGroup | null
}

export async function listCompanyGroups(companyId: string): Promise<AcademicGroup[]> {
  const col = await getAcademicGroupsCollection()
  return (await col.find({ companyId }, { projection: { _id: 0 } }).toArray()) as AcademicGroup[]
}

export async function listSessionAttendances(companyId: string, sessionId: string): Promise<StudentAttendance[]> {
  const col = await getStudentAttendancesCollection()
  return (await col.find({ companyId, sessionId }, { projection: { _id: 0 } }).toArray()) as StudentAttendance[]
}

export async function findStudentAttendance(companyId: string, sessionId: string, estudianteUserId: string): Promise<StudentAttendance | null> {
  const col = await getStudentAttendancesCollection()
  return (await col.findOne({ companyId, sessionId, estudianteUserId }, { projection: { _id: 0 } })) as StudentAttendance | null
}

/** Últimas asistencias de un alumno (más reciente primero). Usa el índice companyId+estudianteUserId+fecha. */
export async function recentStudentAttendances(companyId: string, estudianteUserId: string, limit: number): Promise<StudentAttendance[]> {
  const col = await getStudentAttendancesCollection()
  return (await col.find({ companyId, estudianteUserId }, { projection: { _id: 0 } })
    .sort({ fecha: -1, createdAt: -1 }).limit(Math.max(1, limit)).toArray()) as StudentAttendance[]
}

/** companyId de quien llama: el del usuario leído, o el del token (igual que hoy). */
export function companyOf(user: { companyId?: string } | null | undefined, tokenCompanyId: string): string {
  return user?.companyId || tokenCompanyId
}

/** Alerta de faltas consecutivas abierta (no resuelta) de un alumno, la más reciente. */
export async function findOpenStreakAlert(companyId: string, usuarioAfectadoId: string): Promise<AsistenciaAlerta | null> {
  const col = await getAsistenciaAlertasCollection()
  return (await col.find({ companyId, usuarioAfectadoId, tipo: 'faltas_consecutivas', resuelta: { $ne: true } }, { projection: { _id: 0 } })
    .sort({ createdAt: -1 }).limit(1).next()) as AsistenciaAlerta | null
}

export async function findInstructorAttendance(companyId: string, sessionId: string): Promise<InstructorAttendance | null> {
  const col = await getInstructorAttendancesCollection()
  return (await col.findOne({ companyId, sessionId }, { projection: { _id: 0 } })) as InstructorAttendance | null
}

export async function listCompanyAlerts(companyId: string): Promise<AsistenciaAlerta[]> {
  const col = await getAsistenciaAlertasCollection()
  return (await col.find({ companyId }, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(2000).toArray()) as AsistenciaAlerta[]
}

export async function findAlert(companyId: string, id: string): Promise<AsistenciaAlerta | null> {
  const col = await getAsistenciaAlertasCollection()
  return (await col.findOne({ companyId, id }, { projection: { _id: 0 } })) as AsistenciaAlerta | null
}

export async function listCompanyJustificaciones(companyId: string, solicitanteUserId?: string): Promise<Justificacion[]> {
  const col = await getJustificacionesCollection()
  const filter: Record<string, unknown> = { companyId }
  if (solicitanteUserId) filter.solicitanteUserId = solicitanteUserId
  return (await col.find(filter, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(2000).toArray()) as Justificacion[]
}

export async function findStudentAttendanceById(companyId: string, id: string): Promise<StudentAttendance | null> {
  const col = await getStudentAttendancesCollection()
  return (await col.findOne({ companyId, id }, { projection: { _id: 0 } })) as StudentAttendance | null
}

/** Asistencias de la institución en un rango de fechas (índice companyId+fecha). */
export async function listAttendancesInRange(
  companyId: string,
  from: string,
  to: string,
  extra: { academicGroupIds?: string[]; estudianteUserId?: string; subjectId?: string; validacionIngreso?: string } = {},
): Promise<StudentAttendance[]> {
  const col = await getStudentAttendancesCollection()
  const filter: Record<string, unknown> = { companyId }
  if (from || to) filter.fecha = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) }
  if (extra.academicGroupIds) filter.academicGroupId = { $in: extra.academicGroupIds }
  if (extra.estudianteUserId) filter.estudianteUserId = extra.estudianteUserId
  if (extra.subjectId) filter.subjectId = extra.subjectId
  if (extra.validacionIngreso) filter.validacionIngreso = extra.validacionIngreso
  return (await col.find(filter, { projection: { _id: 0 } }).toArray()) as StudentAttendance[]
}

export async function listSubjectsByIds(companyId: string, ids: string[]): Promise<Subject[]> {
  if (!ids.length) return []
  const col = await getSubjectsCollection()
  return (await col.find({ companyId, id: { $in: ids } }, { projection: { _id: 0 } }).toArray()) as Subject[]
}
