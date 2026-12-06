/**
 * Reglas de acceso y utilidades de seguridad de Horarios (lógica pura, sin BD).
 *
 *  - Quién es docente de un grupo o sesión (principal o secundario).
 *  - Qué datos de un usuario se pueden mostrar (nunca biometría ni PIN).
 *  - QR de asistencia firmado (HMAC): ya no se puede fabricar uno a mano.
 *  - Minutos de tardanza con la hora de la institución, no la del servidor.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { getQrSecret } from '../../../core/config.js'

type GroupLike = { docenteUserId?: string; docentes?: Array<{ docenteUserId: string }>; estudianteUserIds?: string[] }
type SessionLike = { docenteUserId?: string; academicGroupId?: string }

/** Docente del grupo: el principal o cualquiera de su lista de docentes. */
export function isTeacherOfGroup(group: GroupLike | undefined | null, userId: string): boolean {
  if (!group || !userId) return false
  if (group.docenteUserId === userId) return true
  return (group.docentes ?? []).some((d) => d.docenteUserId === userId)
}

/** Docente de la sesión: el asignado a la clase o un docente de su grupo. */
export function isTeacherOfSession(session: SessionLike | undefined | null, group: GroupLike | undefined | null, userId: string): boolean {
  if (!session || !userId) return false
  if (session.docenteUserId === userId) return true
  return isTeacherOfGroup(group, userId)
}

export function isStudentOfGroup(group: GroupLike | undefined | null, userId: string): boolean {
  return Boolean(group && userId && (group.estudianteUserIds ?? []).includes(userId))
}

/**
 * ¿Puede `viewer` ver los datos de asistencia del estudiante `studentId`?
 *  - admin / supervisor: cualquiera de su institución.
 *  - docente: alumnos de los grupos donde enseña.
 *  - estudiante: solo los suyos.
 */
export function canViewStudent(
  viewer: { role: string; userId: string },
  studentId: string,
  groups: GroupLike[],
): boolean {
  if (viewer.role === 'admin' || viewer.role === 'supervisor' || viewer.role === 'root') return true
  if (viewer.role === 'estudiante') return viewer.userId === studentId
  if (viewer.role === 'docente') {
    return groups.some((g) => isTeacherOfGroup(g, viewer.userId) && isStudentOfGroup(g, studentId))
  }
  return false
}

type Viewer = { role: string; userId: string }

/** ¿El docente enseña en algún grupo donde está este alumno? */
export function isStudentOfTeacher(teacherId: string, studentId: string, groups: GroupLike[]): boolean {
  return groups.some((g) => isTeacherOfGroup(g, teacherId) && isStudentOfGroup(g, studentId))
}

/**
 * A4 — ¿Puede `viewer` ver la alerta?
 *  - admin / supervisor: todas las de su institución.
 *  - docente: las suyas y las de alumnos de sus grupos.
 *  - estudiante: solo las suyas.
 */
export function canSeeAlert(viewer: Viewer, alerta: { usuarioAfectadoId: string; usuarioAfectadoRole?: string }, groups: GroupLike[]): boolean {
  if (viewer.role === 'admin' || viewer.role === 'supervisor' || viewer.role === 'root') return true
  if (alerta.usuarioAfectadoId === viewer.userId) return true
  if (viewer.role === 'docente') {
    return alerta.usuarioAfectadoRole !== 'docente' && isStudentOfTeacher(viewer.userId, alerta.usuarioAfectadoId, groups)
  }
  return false
}

/** A4 — ¿Puede ver la excusa? Mismo criterio que las alertas. */
export function canSeeJustificacion(viewer: Viewer, j: { solicitanteUserId: string; solicitanteRole?: string }, groups: GroupLike[]): boolean {
  if (viewer.role === 'admin' || viewer.role === 'supervisor' || viewer.role === 'root') return true
  if (j.solicitanteUserId === viewer.userId) return true
  if (viewer.role === 'docente') {
    return j.solicitanteRole === 'estudiante' && isStudentOfTeacher(viewer.userId, j.solicitanteUserId, groups)
  }
  return false
}

/**
 * ¿Puede revisar (aprobar o rechazar) la excusa? Nadie revisa las suyas.
 * admin y coordinación: todas; docente: las de alumnos de sus grupos.
 */
export function canReviewJustificacion(viewer: Viewer, j: { solicitanteUserId: string; solicitanteRole?: string }, groups: GroupLike[]): boolean {
  if (j.solicitanteUserId === viewer.userId) return false
  if (viewer.role === 'admin' || viewer.role === 'supervisor') return true
  if (viewer.role === 'docente') return j.solicitanteRole === 'estudiante' && isStudentOfTeacher(viewer.userId, j.solicitanteUserId, groups)
  return false
}

/** Campos que nunca salen del servidor (biometría y credenciales). */
const SENSITIVE_USER_FIELDS = ['passwordHash', 'pinHash', 'faceDescriptor', 'faceProfile', 'biometric', 'webauthn', 'credentials'] as const

export function publicUser<T extends Record<string, unknown>>(user: T): Omit<T, typeof SENSITIVE_USER_FIELDS[number]> {
  const copy: Record<string, unknown> = { ...user }
  for (const k of SENSITIVE_USER_FIELDS) delete copy[k]
  return copy as Omit<T, typeof SENSITIVE_USER_FIELDS[number]>
}

// ── QR firmado ────────────────────────────────────────────────────────────

function qrSecret(): string {
  return getQrSecret()
}

function sign(payloadB64: string, secret: string): string {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

/** Token `payload.firma`: el payload es legible, pero sin la clave no se puede crear ni alterar. */
export function signQrToken(data: { sessionId: string; companyId: string; exp: string; nonce: string }, secret = qrSecret()): string {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url')
  return `${payload}.${sign(payload, secret)}`
}

/**
 * Crea el token del QR de una sesión. El QR debe codificar ESTE token (firmado),
 * no el `payload`, que es JSON sin firma. Rotación sugerida: cada 45 s con 2 min de vida.
 */
export function createSessionQrToken(sessionId: string, companyId: string, expiracionMin = 30, now = Date.now(), secret = qrSecret()): { token: string; payload: string; expiracion: string } {
  const expiracion = new Date(now + expiracionMin * 60_000).toISOString()
  const data = { sessionId, companyId, exp: expiracion, nonce: randomBytes(6).toString('base64url') }
  return { token: signQrToken(data, secret), payload: JSON.stringify(data), expiracion }
}

export function verifyQrToken(token: string, now = new Date(), secret = qrSecret()): { sessionId: string; companyId: string } | null {
  const [payload, sig, extra] = String(token || '').split('.')
  if (!payload || !sig || extra !== undefined) return null
  const expected = Buffer.from(sign(payload, secret))
  const given = Buffer.from(sig)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sessionId?: string; companyId?: string; exp?: string }
    if (!d.sessionId || !d.companyId || !d.exp) return null
    const exp = Date.parse(d.exp)
    if (!Number.isFinite(exp) || exp < now.getTime()) return null
    return { sessionId: d.sessionId, companyId: d.companyId }
  } catch {
    return null
  }
}

// ── Hora local de la institución ──────────────────────────────────────────

/** Minutos desde la medianoche en la zona horaria indicada. */
export function minutesOfDayInTimezone(iso: string, timezone = 'America/Bogota'): number {
  const d = new Date(iso)
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)
  }
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0)
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  return (h % 24) * 60 + m
}

/**
 * Minutos de tardanza (después de la tolerancia). Antes se usaba la hora del
 * servidor (UTC en Render): con Bogotá daba 5 h de desfase.
 */
export function lateMinutes(horaInicio: string, ingresoISO: string, toleranciaMin = 0, timezone = 'America/Bogota'): number {
  const [h, m] = String(horaInicio || '').split(':').map(Number)
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0
  const diff = minutesOfDayInTimezone(ingresoISO, timezone) - (h * 60 + m)
  return Math.max(0, diff - Math.max(0, toleranciaMin))
}

/** Instante (ms) en que empieza `fecha` + `hora` en la zona horaria indicada. */
export function localDateTimeToMs(fecha: string, hora: string, timezone = 'America/Bogota'): number {
  const guess = Date.parse(`${fecha}T${hora}:00Z`)
  if (!Number.isFinite(guess)) return NaN
  // Desfase de la zona en ese momento: hora local - hora UTC.
  const localMin = minutesOfDayInTimezone(new Date(guess).toISOString(), timezone)
  const utcMin = new Date(guess).getUTCHours() * 60 + new Date(guess).getUTCMinutes()
  let offset = localMin - utcMin
  if (offset > 720) offset -= 1440
  if (offset < -720) offset += 1440
  return guess - offset * 60_000
}
