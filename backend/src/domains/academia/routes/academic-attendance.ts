import { Router } from 'express'
import { resolveCompanyIdForUser, requireCompanyType } from '../lib/access.js'
import {
  calcularMinutosTardanza,
  createAsistenciaAlerta,
  createFaceVerificationLog,
  createInstructorAttendance,
  createJustificacion,
  createStudentAttendance,
  readDatabase,
  updateInstructorAttendance,
  updateJustificacion,
  updateStudentAttendance,
  updateUser,
  updateUserLocal,
  upsertInstructorAttendance,
  upsertStudentAttendance,
  validarQrTokenSesion,
} from '../lib/database.js'
import { registerFace, verifyFace } from '../lib/face-recognition.js'
import { canViewStudent, isTeacherOfGroup, isTeacherOfSession } from '../lib/security.js'
import { checkWithinLocation, todayInTimezone } from '../lib/geo.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { readLocalUser, updateAsistenciaAlerta, updateClassSession } from '../lib/database.js'
import {
  companyOf, findCompany, findGroup, findOpenStreakAlert, findSession, findStudentAttendance, findUserLite, listSessionAttendances,
  listUsersLite, recentStudentAttendances, type UserLite,
} from '../lib/scoped-read.js'
import {
  calcularResumenSesion, debeRegistrarIngresoQr, ESTADOS_VALIDOS, parseClientSavedAt, resolverConfirmacion, type MotivoOmision,
} from '../lib/attendance-confirm.js'
import { decidirAlerta, mensajeAlerta, nivelAlerta, rachaAusencias } from '../lib/attendance-alerts.js'
import type {
  AsistenciaAlerta,
  AsistenciaEstado,
  EnhancedFaceProfile,
  IngresoValidacion,
  Justificacion,
  LivenessChallenge,
  StudentAttendance,
} from '../types.js'

export const academicAttendanceRouter = Router()
academicAttendanceRouter.use(requireAuth)
academicAttendanceRouter.use(requireCompanyType('academia'))

const adminOrDocente = requireRole(['admin', 'docente'])
const adminOrSupervisor = requireRole(['admin', 'supervisor'])

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function calcularEstadoAsistenciaPorTardanza(minutosTardanza: number, maxTardanzaSinFalta = 0): AsistenciaEstado {
  if (minutosTardanza === 0) return 'presente'
  if (maxTardanzaSinFalta > 0 && minutosTardanza <= maxTardanzaSinFalta) return 'tardanza'
  return 'tardanza'
}

// ─────────────────────────────────────────────────────────────────────────────
// INGRESO DE ESTUDIANTE — por QR, biométrico facial o manual
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /academic-attendance/student/ingreso-qr — Estudiante escanea el QR de la sesión.
 * Body: { qrToken, photoBase64? }  (latitude/longitude se ignoran: el QR prueba presencia)
 * Errores con `code`: QR_INVALIDO (400), QR_OTRO_DIA (409), SESION_CERRADA (409),
 * NO_ES_TU_GRUPO (403), QR_OTRA_INSTITUCION (403), SOLO_ESTUDIANTES (403).
 * B1: lecturas acotadas (recibe ráfagas de 20–40 escaneos por minuto al empezar la clase).
 */
academicAttendanceRouter.post('/student/ingreso-qr', async (req, res) => {
  const { qrToken, photoBase64 } = req.body ?? {}
  if (!qrToken) return res.status(400).json({ message: 'QR token es requerido.', code: 'QR_INVALIDO' })

  const decoded = validarQrTokenSesion(String(qrToken))
  if (!decoded) return res.status(400).json({ message: 'QR vencido o inválido. Escanea el código que está en pantalla ahora.', code: 'QR_INVALIDO' })

  const user = await findUserLite(req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  if (user.role !== 'estudiante') {
    return res.status(403).json({ message: 'Solo estudiantes pueden registrar ingreso por QR.', code: 'SOLO_ESTUDIANTES' })
  }
  const companyId = companyOf(user, req.authUser!.companyId)
  if (decoded.companyId !== companyId) return res.status(403).json({ message: 'Este QR no pertenece a tu institución.', code: 'QR_OTRA_INSTITUCION' })

  const session = await findSession(decoded.sessionId, companyId)
  if (!session) return res.status(404).json({ message: 'Sesión de clase no encontrada.' })
  if (session.estado === 'cancelada' || session.estado === 'finalizada') {
    return res.status(409).json({ message: 'La clase ya terminó o fue cancelada.', code: 'SESION_CERRADA' })
  }

  const [grupo, company] = await Promise.all([findGroup(session.academicGroupId, companyId), findCompany(companyId)])
  if (!grupo || !grupo.estudianteUserIds.includes(user.id)) {
    return res.status(403).json({ message: 'No perteneces a este grupo.', code: 'NO_ES_TU_GRUPO' })
  }
  // El QR solo sirve el día de la clase (en la hora de la institución).
  if (session.fecha !== todayInTimezone(company?.settings?.timezone)) {
    return res.status(409).json({ message: 'Este QR es de una clase de otro día.', code: 'QR_OTRO_DIA' })
  }

  // Si el docente ya confirmó (o ya marcó antes), el QR no cambia nada.
  const existente = await findStudentAttendance(companyId, session.id, user.id)
  if (!debeRegistrarIngresoQr(existente)) {
    return res.json({
      success: true,
      yaRegistrado: true,
      attendance: existente,
      session: { id: session.id, nombre: session.academicGroupNombre, subject: session.subjectNombre, fecha: session.fecha, horaInicio: session.horaInicio },
      minutosTardanza: existente?.minutosTardanza ?? 0,
      validacionIngreso: existente?.validacionIngreso,
    })
  }

  const tolerancia = session.toleranciaIngresoMin ?? company?.settings?.toleranciaIngresoMin ?? 15
  const maxTardanza = 30

  // Verificación biométrica facial si hay foto (opcional; el QR nunca la exige).
  let validacionIngreso: IngresoValidacion = 'qr_ok'
  let confianzaRostro: number | undefined
  if (photoBase64 && company?.settings?.requireBiometric) {
    const resultado = await verifyFace(user.id, String(photoBase64))
    if (!resultado.verified) {
      return res.status(403).json({
        message: 'Verificación facial falló: el rostro no coincide con el registrado.',
        code: 'FACE_MISMATCH',
        confidence: resultado.confidence,
      })
    }
    // Sin servicio facial (o sin rostro registrado) no hubo verificación real:
    // el ingreso queda pendiente de validar por el docente o coordinador.
    validacionIngreso = resultado.model === 'bypass' ? 'pendiente' : 'biometrico_ok'
    confianzaRostro = resultado.model === 'bypass' ? undefined : resultado.confidence
  }

  const ahora = new Date().toISOString()
  const minutosTardanza = calcularMinutosTardanza(session.horaInicio, ahora, tolerancia, company?.settings?.timezone)
  const estadoBase = calcularEstadoAsistenciaPorTardanza(minutosTardanza, maxTardanza)

  const att = await upsertStudentAttendance(
    { sessionId: session.id, estudianteUserId: user.id },
    {
      companyId,
      sessionId: session.id,
      academicGroupId: session.academicGroupId,
      subjectId: session.subjectId,
      fecha: session.fecha,
      estudianteUserId: user.id,
      estudianteNombre: user.nombreCompleto,
      estado: estadoBase,
      horaIngreso: ahora,
      metodo: photoBase64 ? 'biometrico_facial' : 'qr',
      validacionIngreso,
      minutosTardanza,
      ...(confianzaRostro !== undefined ? { observaciones: `Confianza facial: ${confianzaRostro}%` } : {}),
      ...(existente ? {} : { createdAt: ahora }),
      updatedAt: ahora,
    },
  )

  res.json({
    success: true,
    attendance: att,
    session: { id: session.id, nombre: session.academicGroupNombre, subject: session.subjectNombre, fecha: session.fecha, horaInicio: session.horaInicio },
    minutosTardanza,
    validacionIngreso,
  })
})

/** POST /academic-attendance/student/ingreso-biometrico — Ingreso con rostro (sin QR, busca sesión activa) */
academicAttendanceRouter.post('/student/ingreso-biometrico', async (req, res) => {
  const { imageBase64, latitude, longitude, sessionId } = req.body ?? {}
  if (!imageBase64) return res.status(400).json({ message: 'Captura facial es requerida.' })

  const db = await readDatabase()
  const user = db.users.find((u) => u.id === req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  if (user.role !== 'estudiante') return res.status(403).json({ message: 'Rol no permitido.' })
  const companyId = user.companyId || req.authUser!.companyId

  // Verificar rostro
  const resultado = await verifyFace(user.id, String(imageBase64))
  if (!resultado.verified) {
    return res.status(403).json({
      message: 'Rostro no coincide con el registrado.',
      confidence: resultado.confidence,
    })
  }

  // Sin servicio facial (o sin rostro registrado) la foto NO se verificó:
  // el ingreso se guarda como pendiente para que lo valide el docente o
  // coordinador, en vez de marcarlo como "biométrico OK".
  const rostroVerificado = resultado.model !== 'bypass'

  // Registrar log biométrico
  await createFaceVerificationLog({
    verified: rostroVerificado && resultado.verified,
    confidence: resultado.confidence,
    distance: resultado.distance,
    method: 'ingreso_clase',
    createdAt: new Date().toISOString(),
  })

  // Buscar sesión activa de hoy para los grupos del estudiante (fecha en zona horaria de la academia)
  const tzCompanyBio = db.companies.find((c) => c.id === companyId)
  const hoy = todayInTimezone(tzCompanyBio?.settings.timezone)
  const misGrupos = db.academicGroups.filter((g) => g.companyId === companyId && g.estudianteUserIds.includes(user.id)).map((g) => g.id)
  // Solo clases activas (programada/en_curso): no se marca ingreso en finalizadas ni canceladas.
  const sesionesHoy = db.classSessions
    .filter((s) => s.companyId === companyId && s.fecha === hoy && misGrupos.includes(s.academicGroupId)
      && (s.estado === 'programada' || s.estado === 'en_curso'))
    .sort((a, b) => a.horaInicio.localeCompare(b.horaInicio))

  // Si el cliente indica la sesión que eligió, usarla (respeta la clase virtual
  // concreta). Si no, caer a la primera clase del día.
  const session = sessionId
    ? sesionesHoy.find((s) => s.id === sessionId)
    : sesionesHoy[0]

  if (!session) {
    return res.status(404).json({ message: 'No tienes clases activas para hoy. No puedes marcar ingreso.' })
  }

  // ── Validación de sede: debe estar dentro del radio (se omite si la clase es virtual) ──
  if (session.ubicacionId && !session.esVirtual) {
    const sede = db.locations.find((l) => l.id === session.ubicacionId && l.companyId === companyId)
    if (sede && (sede.latitud && sede.longitud)) {
      const lat = typeof latitude === 'number' ? latitude : Number(latitude)
      const lon = typeof longitude === 'number' ? longitude : Number(longitude)
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return res.status(400).json({ message: 'Debes compartir tu ubicación para marcar ingreso en la sede.' })
      }
      const check = checkWithinLocation(sede, lat, lon)
      if (check && !check.withinRange) {
        return res.status(403).json({
          message: `Estás fuera de la sede "${sede.nombre}". Debes estar a menos de ${check.allowedRadiusMeters} m (estás a ${check.distanceMeters} m).`,
          code: 'FUERA_DE_SEDE',
          distanceMeters: check.distanceMeters,
          allowedRadiusMeters: check.allowedRadiusMeters,
        })
      }
    }
  }

  const company = db.companies.find((c) => c.id === companyId)
  const tolerancia = session.toleranciaIngresoMin ?? company?.settings.toleranciaIngresoMin ?? 15
  const ahora = new Date().toISOString()
  const minutosTardanza = calcularMinutosTardanza(session.horaInicio, ahora, tolerancia, company?.settings.timezone)
  const estadoBase = calcularEstadoAsistenciaPorTardanza(minutosTardanza, 30)

  const att = await upsertStudentAttendance(
    { sessionId: session.id, estudianteUserId: user.id },
    {
      companyId,
      sessionId: session.id,
      academicGroupId: session.academicGroupId,
      subjectId: session.subjectId,
      fecha: session.fecha,
      estudianteUserId: user.id,
      estudianteNombre: user.nombreCompleto,
      estado: estadoBase,
      horaIngreso: ahora,
      metodo: 'biometrico_facial',
      validacionIngreso: rostroVerificado ? 'biometrico_ok' : 'pendiente',
      minutosTardanza,
      createdAt: ahora,
      updatedAt: ahora,
    },
  )

  res.json({
    success: true,
    attendance: att,
    session: { id: session.id, nombre: session.academicGroupNombre, subject: session.subjectNombre },
    minutosTardanza,
    confidence: resultado.confidence,
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ASISTENCIA DOCENTE / INSTRUCTOR (confirmación de asistencia del formador)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /academic-attendance/student/my-today — sesiones de HOY del estudiante,
 * con datos de la sede (coordenadas) y si ya marcó ingreso. Para el dashboard.
 */
academicAttendanceRouter.get('/student/my-today', requireRole(['estudiante']), async (req, res) => {
  const db = await readDatabase()
  const user = db.users.find((u) => u.id === req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  const companyId = user.companyId || req.authUser!.companyId
  const tzToday = db.companies.find((c) => c.id === companyId)
  const hoy = todayInTimezone(tzToday?.settings.timezone)

  const misGrupos = db.academicGroups
    .filter((g) => g.companyId === companyId && g.estudianteUserIds.includes(user.id))
    .map((g) => g.id)

  const sesiones = db.classSessions
    .filter((s) => s.companyId === companyId && s.fecha === hoy && misGrupos.includes(s.academicGroupId) && s.estado !== 'cancelada')
    .sort((a, b) => a.horaInicio.localeCompare(b.horaInicio))
    .map((s) => {
      const sede = s.ubicacionId ? db.locations.find((l) => l.id === s.ubicacionId) : undefined
      const att = db.studentAttendances.find((a) => a.sessionId === s.id && a.estudianteUserId === user.id)
      return {
        id: s.id,
        subjectNombre: s.subjectNombre,
        academicGroupNombre: s.academicGroupNombre,
        docenteNombre: s.docenteNombre,
        fecha: s.fecha,
        horaInicio: s.horaInicio,
        horaFin: s.horaFin,
        estado: s.estado,
        esVirtual: Boolean(s.esVirtual),
        sede: sede ? {
          id: sede.id, nombre: sede.nombre, direccion: sede.direccion,
          latitud: sede.latitud, longitud: sede.longitud, radioTolerancia: sede.radioTolerancia,
        } : null,
        yaMarcoIngreso: Boolean(att?.horaIngreso),
        miEstado: att?.estado ?? null,
      }
    })

  res.json({ fecha: hoy, total: sesiones.length, sesiones })
})

/** GET /academic-attendance/instructor/my-sessions-hoy — Sesiones de hoy del docente autenticado */
academicAttendanceRouter.get('/instructor/my-sessions-hoy', requireRole(['docente']), async (req, res) => {
  const db = await readDatabase()
  const user = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = user?.companyId || req.authUser!.companyId
  const tzInst = db.companies.find((c) => c.id === companyId)
  const hoy = todayInTimezone(tzInst?.settings.timezone)
  const sessions = db.classSessions
    .filter((s) => s.companyId === companyId && s.docenteUserId === user?.id && s.fecha === hoy)
    .sort((a, b) => a.horaInicio.localeCompare(b.horaInicio))

  const result = await Promise.all(sessions.map(async (s) => {
    const att = db.instructorAttendances.find((a) => a.sessionId === s.id)
    const estudiantes = db.studentAttendances.filter((a) => a.sessionId === s.id)
    return { session: s, instructorAttendance: att ?? null, estudianteCount: estudiantes.length }
  }))
  res.json(result)
})

/** POST /academic-attendance/instructor/confirmar — Docente confirma su propia asistencia a la sesión */
academicAttendanceRouter.post('/instructor/confirmar', requireRole(['docente', 'admin']), async (req, res) => {
  const { sessionId, metodo, latitude, longitude, imageBase64 } = req.body ?? {}
  if (!sessionId) return res.status(400).json({ message: 'sessionId es requerido.' })

  const db = await readDatabase()
  const user = db.users.find((u) => u.id === req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  const companyId = user.companyId || req.authUser!.companyId

  const session = db.classSessions.find((s) => s.id === sessionId && s.companyId === companyId)
  if (!session) return res.status(404).json({ message: 'Sesión no encontrada.' })
  if (user.role === 'docente' && session.docenteUserId !== user.id) {
    return res.status(403).json({ message: 'Esta sesión no te corresponde como docente.' })
  }
  if (session.estado === 'cancelada') return res.status(409).json({ message: 'Sesión cancelada.' })

  // Opcional: verificación facial del docente
  let validacion: IngresoValidacion = 'pendiente'
  let confidence: number | undefined
  if (imageBase64) {
    const r = await verifyFace(user.id, String(imageBase64))
    if (!r.verified) {
      return res.status(403).json({ message: 'Verificación facial del docente falló.', confidence: r.confidence })
    }
    validacion = 'biometrico_ok'
    confidence = r.confidence
  }

  const ahora = new Date().toISOString()
  const metodoIngreso = (metodo === 'qr' || metodo === 'biometrico_facial' || metodo === 'pin') ? metodo : 'manual'

  // Registro de asistencia docente
  const att = await upsertInstructorAttendance(
    { sessionId: session.id },
    {
      companyId,
      sessionId: session.id,
      academicGroupId: session.academicGroupId,
      subjectId: session.subjectId,
      fecha: session.fecha,
      docenteUserId: session.docenteUserId,
      docenteNombre: session.docenteNombre ?? user.nombreCompleto,
      horaLlegada: ahora,
      estado: 'presente',
      metodoIngreso,
      validacionIngreso: validacion,
      createdAt: ahora,
      updatedAt: ahora,
    },
  )

  // Marcar en la sesión que el docente asistió
  if (!session.docenteAsistencia?.marcado) {
    session.docenteAsistencia = {
      marcado: true,
      marcadoA: ahora,
      metodo: metodoIngreso === 'biometrico_facial' ? 'biometrico_facial' : metodoIngreso === 'qr' ? 'qr' : 'manual',
      horaLlegada: ahora,
    }
    session.updatedAt = ahora
    await updateClassSession(session)
  }

  res.json({ success: true, attendance: att, session, confidence })
})

/**
 * PATCH /academic-attendance/instructor/:attendanceId/confirmacion-supervisor
 * Admin/supervisor confirma la asistencia del docente
 */
academicAttendanceRouter.patch('/instructor/:attendanceId/confirmacion-supervisor', adminOrSupervisor, async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { horasCatedraCumplidas, estado, observaciones } = req.body ?? {}

  const att = db.instructorAttendances.find((a) => a.id === req.params.attendanceId && a.companyId === companyId)
  if (!att) return res.status(404).json({ message: 'Asistencia docente no encontrada.' })

  if (horasCatedraCumplidas !== undefined) att.horasCatedraCumplidas = Number(horasCatedraCumplidas)
  if (estado && ['presente', 'ausente', 'tardanza', 'justificado'].includes(String(estado))) att.estado = estado as any
  if (observaciones !== undefined) att.observaciones = String(observaciones)
  att.confirmadoPor = currentUser?.id
  att.confirmadoPorNombre = currentUser?.nombreCompleto
  att.confirmadoA = new Date().toISOString()
  att.validacionIngreso = 'validado'
  att.updatedAt = new Date().toISOString()

  await updateInstructorAttendance(att)
  res.json(att)
})

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRMACIÓN DOCENTE DE ASISTENCIAS DE ESTUDIANTES (requerida para oficializar)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /academic-attendance/docente/confirmar-estudiantes — Docente confirma lista de asistencia.
 * Body: { sessionId, clientSavedAt?, confirmaciones: [{ estudianteUserId, estado?, marcarAsistencia?, observaciones? }] }
 * Respuesta: { success, confirmados, resultados, session, resumen, omitidos }
 *
 * A1: docentes secundarios pueden guardar; una excusa aprobada no se pierde; una cola
 * offline vieja no pisa un guardado posterior; el resumen se calcula DESPUÉS de escribir;
 * alertas sin duplicados y sin releer toda la base por cada ausente (B1).
 */
academicAttendanceRouter.post('/docente/confirmar-estudiantes', requireRole(['docente', 'admin']), async (req, res) => {
  const { sessionId, confirmaciones, clientSavedAt } = req.body as {
    sessionId?: string
    clientSavedAt?: string
    confirmaciones?: Array<{
      estudianteUserId: string
      estado?: AsistenciaEstado
      marcarAsistencia?: boolean
      observaciones?: string
    }>
  }
  if (!sessionId || !Array.isArray(confirmaciones)) {
    return res.status(400).json({ message: 'sessionId y confirmaciones[] son requeridos.' })
  }

  const docente = await findUserLite(req.authUser!.userId)
  if (!docente) return res.status(404).json({ message: 'Usuario no encontrado.' })
  const companyId = companyOf(docente, req.authUser!.companyId)

  const session = await findSession(String(sessionId), companyId)
  if (!session) return res.status(404).json({ message: 'Sesión no encontrada.' })
  const grupo = await findGroup(session.academicGroupId, companyId)
  if (docente.role === 'docente' && !isTeacherOfSession(session, grupo, docente.id)) {
    return res.status(403).json({ message: 'No eres docente de esta sesión.' })
  }

  const company = await findCompany(companyId)
  const umbral = company?.settings?.alertaFaltasConsecutivas ?? 3
  const ahoraMs = Date.now()
  const ahora = new Date(ahoraMs).toISOString()
  const clientMs = parseClientSavedAt(clientSavedAt, ahoraMs)
  // Marca de tiempo de la decisión: la del cliente (cola offline) o la del servidor.
  const marca = clientMs !== null ? new Date(Math.min(clientMs, ahoraMs)).toISOString() : ahora

  const existentes = new Map((await listSessionAttendances(companyId, session.id)).map((a) => [a.estudianteUserId, a]))
  const idsPedidos = confirmaciones.map((c) => String(c?.estudianteUserId ?? '')).filter(Boolean)
  const alumnos = new Map((await listUsersLite(companyId, idsPedidos)).map((u) => [u.id, u]))

  const resultados: StudentAttendance[] = []
  const omitidos: Array<{ estudianteUserId: string; motivo: MotivoOmision }> = []
  const ausentes: UserLite[] = []

  for (const c of confirmaciones) {
    const estudiante = alumnos.get(String(c?.estudianteUserId ?? ''))
    if (!estudiante) continue
    if (grupo && !grupo.estudianteUserIds.includes(estudiante.id)) {
      omitidos.push({ estudianteUserId: estudiante.id, motivo: 'no_pertenece_al_grupo' })
      continue
    }
    const estadoFinal: AsistenciaEstado = (c.estado && ESTADOS_VALIDOS.includes(c.estado))
      ? c.estado
      : (c.marcarAsistencia ? 'presente' : 'ausente')

    let att = existentes.get(estudiante.id)
    const decision = resolverConfirmacion(att, estadoFinal, clientMs)
    if (decision.accion === 'omitir') {
      omitidos.push({ estudianteUserId: estudiante.id, motivo: decision.motivo })
      continue
    }

    if (!att) {
      att = await createStudentAttendance({
        companyId,
        sessionId: session.id,
        academicGroupId: session.academicGroupId,
        subjectId: session.subjectId,
        fecha: session.fecha,
        estudianteUserId: estudiante.id,
        estudianteNombre: estudiante.nombreCompleto,
        estado: estadoFinal,
        metodo: 'manual_docente',
        confirmadoPorDocente: true,
        confirmadoPorDocenteA: marca,
        docenteValidadorId: docente.id,
        ...(c.observaciones ? { observaciones: String(c.observaciones).slice(0, 500) } : {}),
        createdAt: ahora,
        updatedAt: ahora,
      })
    } else {
      att.estado = estadoFinal
      att.confirmadoPorDocente = true
      att.confirmadoPorDocenteA = marca
      att.docenteValidadorId = docente.id
      if (c.observaciones !== undefined) att.observaciones = String(c.observaciones ?? '').slice(0, 500)
      att.updatedAt = ahora
      await updateStudentAttendance(att)
    }
    resultados.push(att)
    if (estadoFinal === 'ausente') ausentes.push(estudiante)
  }

  // Alertas: una lectura acotada por ausente (antes: un snapshot completo por ausente).
  for (const est of ausentes) {
    try {
      const recientes = await recentStudentAttendances(companyId, est.id, umbral + 3)
      const racha = rachaAusencias(recientes)
      const abierta = await findOpenStreakAlert(companyId, est.id)
      const accion = decidirAlerta(racha, umbral, abierta)
      if (accion === 'nada') continue
      const detalles = { faltasConsecutivas: racha, alertaFaltasConsecutivas: umbral, ultimaFecha: session.fecha }
      if (accion === 'crear') {
        await createAsistenciaAlerta({
          companyId,
          tipo: 'faltas_consecutivas',
          nivel: nivelAlerta(racha, umbral),
          usuarioAfectadoId: est.id,
          usuarioAfectadoNombre: est.nombreCompleto,
          usuarioAfectadoRole: 'estudiante',
          academicGroupId: session.academicGroupId,
          subjectId: session.subjectId,
          ...(session.subjectNombre ? { subjectNombre: session.subjectNombre } : {}),
          sessionId: session.id,
          mensaje: mensajeAlerta(est.nombreCompleto, racha),
          detalles,
          leida: false,
          createdAt: ahora,
        })
      } else if (abierta) {
        const subio = racha > Number(abierta.detalles?.faltasConsecutivas ?? 0)
        await updateAsistenciaAlerta({
          ...abierta,
          nivel: nivelAlerta(racha, umbral),
          mensaje: mensajeAlerta(est.nombreCompleto, racha),
          detalles: { ...(abierta.detalles ?? {}), ...detalles },
          academicGroupId: session.academicGroupId,
          subjectId: session.subjectId,
          ...(session.subjectNombre ? { subjectNombre: session.subjectNombre } : {}),
          sessionId: session.id,
          leida: subio ? false : abierta.leida,
        })
      }
    } catch (err) {
      // La alerta no debe impedir guardar la lista.
      console.warn('[academia] No se pudo calcular la alerta de faltas:', err instanceof Error ? err.message : err)
    }
  }

  // Resumen DESPUÉS de escribir (antes usaba el snapshot previo y quedaba en 0).
  const todas = await listSessionAttendances(companyId, session.id)
  const resumen = calcularResumenSesion(todas, grupo?.estudianteUserIds ?? [])
  session.asistenciaResumen = resumen
  session.updatedAt = ahora
  await updateClassSession(session)

  res.json({ success: true, confirmados: resultados.length, resultados, session, resumen, omitidos })
})

/** PATCH /academic-attendance/student/:attendanceId/validar-ingreso — Admin/supervisor valida el ingreso */
academicAttendanceRouter.patch('/student/:attendanceId/validar-ingreso', adminOrSupervisor, async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { validacionIngreso, observaciones } = req.body as {
    validacionIngreso?: IngresoValidacion
    observaciones?: string
  }

  const att = db.studentAttendances.find((a) => a.id === req.params.attendanceId && a.companyId === companyId)
  if (!att) return res.status(404).json({ message: 'Asistencia de estudiante no encontrada.' })

  if (validacionIngreso && ['pendiente', 'validado', 'rechazado', 'biometrico_ok', 'qr_ok'].includes(validacionIngreso)) {
    att.validacionIngreso = validacionIngreso
  } else if (validacionIngreso) {
    return res.status(400).json({ message: 'Estado de validación no válido.' })
  }
  if (observaciones !== undefined) att.observaciones = observaciones
  att.validadoPorId = currentUser?.id
  att.validadoPorNombre = currentUser?.nombreCompleto
  att.validadoA = new Date().toISOString()
  att.updatedAt = new Date().toISOString()

  await updateStudentAttendance(att)
  res.json(att)
})

/**
 * POST /academic-attendance/validar-ingresos-masivo
 * Valida en lote los ingresos de estudiantes en una sesión (admin/supervisor)
 */
academicAttendanceRouter.post('/validar-ingresos-masivo', adminOrSupervisor, async (req, res) => {
  const { sessionId, accion, attendanceIds } = req.body as {
    sessionId?: string
    accion?: 'validar_todos' | 'rechazar_todos' | 'personalizado'
    attendanceIds?: string[]
  }
  if (!sessionId) return res.status(400).json({ message: 'sessionId es requerido.' })

  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const ahora = new Date().toISOString()

  let asistencias = db.studentAttendances.filter((a) => a.sessionId === sessionId && a.companyId === companyId)
  if (accion === 'personalizado' && Array.isArray(attendanceIds)) {
    asistencias = asistencias.filter((a) => attendanceIds.includes(a.id))
  }

  const nuevoEstado: IngresoValidacion = (accion === 'rechazar_todos') ? 'rechazado' : 'validado'
  const actualizadas = await Promise.all(asistencias.map(async (a) => {
    a.validacionIngreso = nuevoEstado
    a.validadoPorId = currentUser?.id
    a.validadoPorNombre = currentUser?.nombreCompleto
    a.validadoA = ahora
    a.updatedAt = ahora
    await updateStudentAttendance(a)
    return a
  }))
  res.json({ actualizadas: actualizadas.length, registros: actualizadas })
})

// ─────────────────────────────────────────────────────────────────────────────
// JUSTIFICACIONES
// ─────────────────────────────────────────────────────────────────────────────

academicAttendanceRouter.get('/justificaciones', async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { solicitanteUserId, estado } = req.query
  const role = req.authUser!.role
  let justificaciones = db.justificaciones.filter((j) => j.companyId === companyId)

  if (role === 'estudiante' || role === 'docente') {
    justificaciones = justificaciones.filter((j) => j.solicitanteUserId === currentUser?.id)
  } else if (typeof solicitanteUserId === 'string' && solicitanteUserId) {
    justificaciones = justificaciones.filter((j) => j.solicitanteUserId === solicitanteUserId)
  }
  if (typeof estado === 'string' && estado) {
    justificaciones = justificaciones.filter((j) => j.estado === estado)
  }
  res.json(justificaciones.sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
})

academicAttendanceRouter.post('/justificaciones', async (req, res) => {
  const { tipo, motivo, fechasAfectadas, sessionIds, documentoUrl } = req.body ?? {}
  if (!tipo || !motivo || !Array.isArray(fechasAfectadas)) {
    return res.status(400).json({ message: 'tipo, motivo y fechasAfectadas[] son requeridos.' })
  }
  const tiposValidos = ['medica', 'institucional', 'personal', 'otra']
  if (!tiposValidos.includes(String(tipo))) return res.status(400).json({ message: 'Tipo de justificación no válido.' })

  const db = await readDatabase()
  const user = db.users.find((u) => u.id === req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  const companyId = user.companyId || req.authUser!.companyId

  const company = db.companies.find((c) => c.id === companyId)
  if (company?.settings.requiereExcusaFormal && String(tipo) === 'medica' && !documentoUrl) {
    return res.status(400).json({ message: 'La institución requiere documento soporte para excusas médicas.' })
  }
  const fechas = (fechasAfectadas as unknown[]).map(String).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)).slice(0, 60)
  if (fechas.length === 0) return res.status(400).json({ message: 'Indica al menos una fecha válida (AAAA-MM-DD).' })
  // Solo enlaces http(s): evita guardar "javascript:" u otros esquemas peligrosos.
  const docUrl = documentoUrl ? String(documentoUrl).trim() : ''
  if (docUrl && !/^https?:\/\//i.test(docUrl)) return res.status(400).json({ message: 'El documento soporte debe ser un enlace http(s).' })
  // Solo clases propias: del grupo del estudiante, o dictadas por el docente.
  const misSesiones = (Array.isArray(sessionIds) ? sessionIds.map(String) : []).filter((sid) => {
    const s = db.classSessions.find((x) => x.id === sid && x.companyId === companyId)
    if (!s) return false
    if (user.role === 'docente') return s.docenteUserId === user.id
    const g = db.academicGroups.find((x) => x.id === s.academicGroupId)
    return Boolean(g?.estudianteUserIds.includes(user.id))
  }).slice(0, 100)

  const j = await createJustificacion({
    companyId,
    solicitanteUserId: user.id,
    solicitanteNombre: user.nombreCompleto,
    solicitanteRole: user.role,
    tipo: tipo as any,
    motivo: String(motivo).slice(0, 2000),
    fechasAfectadas: fechas,
    sessionIds: misSesiones.length ? misSesiones : undefined,
    documentoUrl: docUrl || undefined,
    estado: 'pendiente',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  res.status(201).json(j)
})

academicAttendanceRouter.patch('/justificaciones/:id/revisar', adminOrDocente, async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { estado, respuesta, aplicarAsistencias } = req.body as {
    estado?: 'aprobada' | 'rechazada'
    respuesta?: string
    aplicarAsistencias?: boolean
  }

  const j = db.justificaciones.find((x) => x.id === req.params.id && x.companyId === companyId) as Justificacion | undefined
  if (!j) return res.status(404).json({ message: 'Justificación no encontrada.' })
  // Nadie aprueba sus propias excusas. Un docente solo revisa las de alumnos
  // de sus grupos; las de docentes las revisa el administrador.
  if (j.solicitanteUserId === currentUser?.id) {
    return res.status(403).json({ message: 'No puedes revisar tu propia justificación.' })
  }
  if (req.authUser!.role === 'docente') {
    const esAlumnoSuyo = j.solicitanteRole === 'estudiante'
      && db.academicGroups.some((g) => g.companyId === companyId && isTeacherOfGroup(g, req.authUser!.userId) && g.estudianteUserIds.includes(j.solicitanteUserId))
    if (!esAlumnoSuyo) return res.status(403).json({ message: 'Solo puedes revisar justificaciones de alumnos de tus grupos.' })
  }
  if (estado && !['aprobada', 'rechazada'].includes(estado)) {
    return res.status(400).json({ message: 'Estado no válido (aprobada/rechazada).' })
  }
  if (estado) j.estado = estado
  if (respuesta !== undefined) j.respuesta = String(respuesta)
  j.revisadoPorId = currentUser?.id
  j.revisadoPorNombre = currentUser?.nombreCompleto
  j.revisadoA = new Date().toISOString()
  j.updatedAt = new Date().toISOString()
  await updateJustificacion(j)

  // Si aprobada y solicitado, marcar asistencias como justificadas
  if (estado === 'aprobada' && aplicarAsistencias && j.sessionIds?.length) {
    for (const sid of j.sessionIds) {
      const atts = j.solicitanteRole === 'docente'
        ? db.instructorAttendances.filter((a) => a.sessionId === sid && a.docenteUserId === j.solicitanteUserId)
        : db.studentAttendances.filter((a) => a.sessionId === sid && a.estudianteUserId === j.solicitanteUserId)
      for (const a of atts) {
        ;(a as any).estado = 'justificado'
        ;(a as any).justificacionId = j.id
        ;(a as any).updatedAt = new Date().toISOString()
        if (j.solicitanteRole === 'docente') await updateInstructorAttendance(a as any)
        else await updateStudentAttendance(a as any)
      }
    }
  }
  res.json(j)
})

// ─────────────────────────────────────────────────────────────────────────────
// ALERTAS DE ASISTENCIA
// ─────────────────────────────────────────────────────────────────────────────

academicAttendanceRouter.get('/alertas', async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { tipo, leida, nivel } = req.query
  let alertas = db.asistenciaAlertas.filter((a) => a.companyId === companyId)
  if (req.authUser!.role === 'docente' || req.authUser!.role === 'estudiante') {
    alertas = alertas.filter((a) => a.usuarioAfectadoId === currentUser?.id)
  }
  if (typeof tipo === 'string' && tipo) alertas = alertas.filter((a) => a.tipo === tipo)
  if (typeof nivel === 'string' && nivel) alertas = alertas.filter((a) => a.nivel === nivel)
  if (leida !== undefined) alertas = alertas.filter((a) => a.leida === (leida === 'true'))
  res.json(alertas.sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
})

academicAttendanceRouter.patch('/alertas/:id', async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const alerta = db.asistenciaAlertas.find((a) => a.id === req.params.id && a.companyId === companyId) as AsistenciaAlerta | undefined
  if (!alerta) return res.status(404).json({ message: 'Alerta no encontrada.' })
  const role = req.authUser!.role
  const esAdmin = role === 'admin' || role === 'supervisor'
  // Docente/estudiante: solo sus propias alertas (las mismas que ve en el GET).
  if (!esAdmin && alerta.usuarioAfectadoId !== currentUser?.id) {
    return res.status(404).json({ message: 'Alerta no encontrada.' })
  }

  const { leida, resuelta } = req.body ?? {}
  // "Resuelta" es una decisión de la coordinación, no del afectado.
  if (resuelta !== undefined && !esAdmin) {
    return res.status(403).json({ message: 'Solo la coordinación puede marcar una alerta como resuelta.' })
  }
  if (leida !== undefined) {
    alerta.leida = Boolean(leida)
    alerta.leidaPor = currentUser?.id
    alerta.leidaA = new Date().toISOString()
  }
  if (resuelta !== undefined) {
    alerta.resuelta = Boolean(resuelta)
    alerta.resueltaPor = currentUser?.id
    alerta.resueltaA = new Date().toISOString()
  }
  await updateAsistenciaAlerta(alerta)
  res.json(alerta)
})

// ─────────────────────────────────────────────────────────────────────────────
// REGISTRO BIOMÉTRICO FACIAL MEJORADO — multi-foto + perfil mejorado
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /academic-attendance/face/register-enhanced
 * Registra múltiples descriptores faciales (distintos ángulos) y crea EnhancedFaceProfile
 */
academicAttendanceRouter.post('/face/register-enhanced', async (req, res) => {
  const user = await readLocalUser(req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })

  const { fotos, livenessChallenges } = req.body as {
    fotos?: Array<{
      imageBase64: string
      angulo?: 'frente' | 'perfil_izq' | 'perfil_der' | 'arriba' | 'abajo'
      descriptor?: number[]
    }>
    livenessChallenges?: LivenessChallenge[]
  }
  if (!Array.isArray(fotos) || fotos.length === 0 || fotos.length > 10) {
    return res.status(400).json({ message: 'Envía entre 1 y 10 fotos para el registro.' })
  }
  // Una vez registrado, el rostro no se puede reemplazar sin autorización del
  // administrador (allowFaceReRegister): evita registrar la cara de otra persona.
  const yaRegistrado = (user.faceProfile?.faceDescriptors?.length ?? 0) > 0 || Boolean(user.faceDescriptor)
  if (yaRegistrado && !user.allowFaceReRegister) {
    return res.status(409).json({ message: 'Tu rostro ya está registrado. Pide al administrador que habilite un nuevo registro.' })
  }

  const ahora = new Date().toISOString()
  const livenessPassed = Array.isArray(livenessChallenges) && livenessChallenges.length > 0
    ? livenessChallenges.every((c) => c.requerido === false || (c as any).detectado === true)
    : undefined

  // Construir descriptores: si el cliente envía descriptor lo usamos, si no intentamos registrar con el servicio
  const descriptores = await Promise.all(fotos.map(async (f, idx) => {
    if (f.descriptor && Array.isArray(f.descriptor) && f.descriptor.length === 128) {
      return { descriptor: f.descriptor, registeredAt: ahora, angulo: f.angulo ?? (idx === 0 ? 'frente' : undefined) }
    }
    if (f.imageBase64) {
      await registerFace(user.id, f.imageBase64)
    }
    return null
  }))

  const faceProfileExistente = user.faceProfile
  const nuevosDescriptores = [
    ...(faceProfileExistente?.faceDescriptors ?? []),
    ...descriptores.filter((d): d is NonNullable<typeof d> => d !== null),
  ].slice(-20) // máximo 20 descriptores

  const perfilNuevo: EnhancedFaceProfile = {
    faceDescriptors: nuevosDescriptores,
    primaryPhotoUrl: faceProfileExistente?.primaryPhotoUrl,
    registeredAt: faceProfileExistente?.registeredAt ?? ahora,
    registeredBy: faceProfileExistente?.registeredBy,
    lastVerifiedAt: faceProfileExistente?.lastVerifiedAt,
    verificationCount: faceProfileExistente?.verificationCount ?? 0,
    failedAttempts: faceProfileExistente?.failedAttempts ?? 0,
    livenessPassed: livenessPassed ?? faceProfileExistente?.livenessPassed,
    livenessLastPassedAt: livenessPassed ? ahora : faceProfileExistente?.livenessLastPassedAt,
    livenessChallenges: livenessChallenges ?? faceProfileExistente?.livenessChallenges,
    avgConfidence: faceProfileExistente?.avgConfidence,
    recentVerifications: faceProfileExistente?.recentVerifications,
    estado: faceProfileExistente?.estado ?? 'activo',
    dispositivoRegistro: faceProfileExistente?.dispositivoRegistro,
  }

  user.faceProfile = perfilNuevo
  // Mantener compatibilidad legacy con el primer descriptor
  const primerDescriptor = perfilNuevo.faceDescriptors[0]?.descriptor
  if (primerDescriptor && primerDescriptor.length === 128) {
    user.faceDescriptor = primerDescriptor
    user.faceRegisteredAt = perfilNuevo.registeredAt
  }
  user.allowFaceReRegister = false
  await updateUserLocal(user)
  await updateUser(user)

  res.json({
    success: true,
    message: `Registro facial completado. ${nuevosDescriptores.length} foto(s) almacenada(s).`,
    profile: {
      descriptorCount: perfilNuevo.faceDescriptors.length,
      livenessPassed: perfilNuevo.livenessPassed,
      verificationCount: perfilNuevo.verificationCount,
      estado: perfilNuevo.estado,
    },
  })
})

/** GET /academic-attendance/face/profile-enhanced — Devuelve el perfil biométrico mejorado */
academicAttendanceRouter.get('/face/profile-enhanced', async (req, res) => {
  const user = await readLocalUser(req.authUser!.userId)
  if (!user) return res.status(404).json({ message: 'Usuario no encontrado.' })
  const p = user.faceProfile
  res.json({
    tienePerfil: Boolean(p),
    descriptorCount: p?.faceDescriptors.length ?? 0,
    registeredAt: p?.registeredAt ?? user.faceRegisteredAt ?? null,
    lastVerifiedAt: p?.lastVerifiedAt ?? null,
    verificationCount: p?.verificationCount ?? 0,
    failedAttempts: p?.failedAttempts ?? 0,
    livenessPassed: p?.livenessPassed ?? false,
    livenessLastPassedAt: p?.livenessLastPassedAt ?? null,
    avgConfidence: p?.avgConfidence ?? null,
    estado: p?.estado ?? (user.faceDescriptor ? 'activo' : 'sin_registrar'),
    requiereReRegistro: p?.requiereReRegistro ?? Boolean(user.allowFaceReRegister),
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// REPORTES / PORCENTAJES DE ASISTENCIA
// ─────────────────────────────────────────────────────────────────────────────

academicAttendanceRouter.get('/student/:userId/porcentaje-asistencia', async (req, res) => {
  const db = await readDatabase()
  const currentUser = db.users.find((u) => u.id === req.authUser!.userId)
  const companyId = currentUser?.companyId || req.authUser!.companyId
  const { from, to, subjectId, academicGroupId } = req.query
  // Estudiante: solo el suyo. Docente: alumnos de sus grupos. Coordinación: todos.
  const groupsOfCompany = db.academicGroups.filter((g) => g.companyId === companyId)
  if (!canViewStudent({ role: req.authUser!.role, userId: req.authUser!.userId }, req.params.userId, groupsOfCompany)) {
    return res.status(403).json({ message: 'No puedes ver la asistencia de este estudiante.' })
  }

  let atributos = db.studentAttendances.filter((a) => a.companyId === companyId && a.estudianteUserId === req.params.userId)
  if (typeof from === 'string' && from) atributos = atributos.filter((a) => a.fecha >= from)
  if (typeof to === 'string' && to) atributos = atributos.filter((a) => a.fecha <= to)
  if (typeof subjectId === 'string' && subjectId) atributos = atributos.filter((a) => a.subjectId === subjectId)
  if (typeof academicGroupId === 'string' && academicGroupId) atributos = atributos.filter((a) => a.academicGroupId === academicGroupId)

  const total = atributos.length || 1
  const presentes = atributos.filter((a) => a.estado === 'presente').length
  const tardanzas = atributos.filter((a) => a.estado === 'tardanza').length
  const justificados = atributos.filter((a) => a.estado === 'justificado').length
  const ausentes = atributos.filter((a) => a.estado === 'ausente').length
  const porcentajeAsistencia = Math.round(((presentes + tardanzas + justificados) / total) * 1000) / 10
  const porcentajeAsistenciaEstricto = Math.round((presentes / total) * 1000) / 10

  // Por materia
  const porMateria: Array<{
    subjectId: string
    subjectNombre?: string
    total: number
    porcentajeAsistencia: number
  }> = []
  const bySubject = new Map<string, typeof atributos>()
  for (const a of atributos) {
    if (!bySubject.has(a.subjectId)) bySubject.set(a.subjectId, [])
    bySubject.get(a.subjectId)!.push(a)
  }
  for (const [sid, list] of bySubject) {
    const t = list.length || 1
    const p = list.filter((a) => a.estado === 'presente' || a.estado === 'tardanza' || a.estado === 'justificado').length
    porMateria.push({
      subjectId: sid,
      subjectNombre: db.subjects.find((s) => s.id === sid)?.nombre,
      total: list.length,
      porcentajeAsistencia: Math.round((p / t) * 1000) / 10,
    })
  }

  res.json({
    userId: req.params.userId,
    from: from ?? null,
    to: to ?? null,
    totalSesiones: total,
    presentes,
    tardanzas,
    justificados,
    ausentes,
    porcentajeAsistencia,
    porcentajeAsistenciaEstricto,
    porMateria,
  })
})
