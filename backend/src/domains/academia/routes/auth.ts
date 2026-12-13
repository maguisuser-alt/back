import { respondServerError } from '../../../core/errors.js'
import { Router } from 'express'
import { signToken } from '../lib/auth.js'
import { HORARIOS_DENIED, horariosAccessFor } from '../lib/klock-link-access.js'
import { verifyToken as verifyTurnosToken } from '../../turnos/lib/auth.js'
import { getDefaultModulesByType, getDefaultSettings, resolveAllowedModules, resolvePermissionLevels } from '../lib/access.js'
import {
  createCompany,
  createUser,
  findUserInvitationByToken,
  readDatabase,
  updateAcademicGroup,
  updateUserInvitation,
} from '../lib/database.js'
import { createAttemptLimiter, isReservedDocument, isValidPin, isWeakPin } from '../lib/staff-link.js'
import {
  checkPin, ensureCompanyForTurnos, hasPin, readTurnosCompany, readTurnosUser, setPin, staffUserForDocument, upsertStaffUser,
} from '../lib/turnos-link.js'

export const authRouter = Router()

/**
 * POST /api/auth/embed
 * Ingreso embebido desde el producto de turnos: NO pide login.
 * Recibe el contexto de la sesión de turnos (companyId externo, nombre de la
 * institución, usuario, rol) y:
 *  - crea/reutiliza la institución en la DB de academia (keyed por externalId),
 *  - crea/reutiliza un usuario administrador puente para esa institución,
 *  - devuelve un token + usuario como el login normal.
 * Así, al entrar, Academia carga con el nombre de la compañía y sus opciones.
 */
authRouter.post('/embed', async (request, response) => {
  try {
    // Antes se aceptaba cualquier companyId sin verificar y se entraba como
    // administrador: cualquiera podía abrir los datos de otra empresa. Ahora se
    // exige la sesión de turnos (JWT firmado) y se usa el usuario REAL.
    const { turnosToken } = request.body ?? {}
    if (typeof turnosToken !== 'string' || !turnosToken) {
      response.status(401).json({ code: 'TURNOS_SESSION_REQUIRED', message: 'Abre Horarios desde tu sesión de turnos (actualiza la página de turnos).' })
      return
    }
    let auth: { userId: string; companyId: string; role: string }
    try {
      auth = verifyTurnosToken(turnosToken) as typeof auth
    } catch {
      response.status(401).json({ code: 'TURNOS_SESSION_INVALID', message: 'Tu sesión de turnos venció. Vuelve a iniciar sesión en turnos.' })
      return
    }
    const turnosUser = await readTurnosUser(auth.userId)
    if (!turnosUser || turnosUser.activa === false) {
      response.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario de turnos no está activo.' })
      return
    }
    const turnosCompanyId = turnosUser.companyId || auth.companyId
    const turnosCompany = await readTurnosCompany(turnosCompanyId)
    if (turnosCompany && turnosCompany.activa === false) {
      response.status(403).json({ message: 'Tu empresa está inactiva.' })
      return
    }

    // Permisos por usuario (ADR 0007): el admin pudo quitar o limitar Horarios a esta persona.
    const access = await horariosAccessFor(turnosUser.id)
    if (access.denied) {
      response.status(403).json(HORARIOS_DENIED)
      return
    }

    const company = await ensureCompanyForTurnos(turnosCompanyId, turnosCompany?.nombre)
    const user = await upsertStaffUser(company, turnosUser)
    if (!user.activa) {
      response.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario no está activo en Horarios.' })
      return
    }
    const db = await readDatabase()
    const token = signToken({ userId: user.id, companyId: company.id, role: user.role })
    response.json({
      token,
      user: {
        id: user.id,
        companyId: company.id,
        nombreCompleto: user.nombreCompleto,
        correo: user.correo,
        cargo: user.cargo,
        role: user.role,
        allowedModules: resolveAllowedModules(db, user),
        permissionLevels: resolvePermissionLevels(db, user),
      },
      company: { id: company.id, nombre: company.nombre, externalId: turnosCompanyId },
      embedRole: user.role,
      accessLevel: access.level,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    console.error('[embed] Error:', message)
    respondServerError(response, error, 'Error en el acceso embebido.')
  }
})

/**
 * POST /api/auth/register-institution
 * Crea una institución educativa y su administrador principal.
 */
authRouter.post('/register-institution', async (request, response) => {
  // Registro público cerrado: cualquiera podía crear una institución, y el
  // admin quedaba sin PIN (quien conociera su documento podía tomar la cuenta).
  // Las instituciones se crean desde turnos o desde el panel root. Para
  // reabrirlo (p. ej. en desarrollo): ALLOW_PUBLIC_INSTITUTION_SIGNUP=true.
  if (process.env.ALLOW_PUBLIC_INSTITUTION_SIGNUP !== 'true') {
    response.status(403).json({ message: 'El registro de instituciones se hace desde el panel de administración. Contacta a soporte.' })
    return
  }
  try {
    const {
      institucion,
      nit,
      correoInstitucion,
      telefonoInstitucion,
      direccionInstitucion,
      ciudadInstitucion,
      adminNombreCompleto,
      adminCorreo,
      adminTelefono,
      adminTipoDocumento,
      adminNumeroDocumento,
    } = request.body ?? {}

    if (!institucion || !nit || !correoInstitucion || !adminNombreCompleto || !adminCorreo || !adminTipoDocumento || !adminNumeroDocumento) {
      response.status(400).json({ message: 'Faltan datos para registrar la institución.' })
      return
    }

    const db = await readDatabase()
    if (db.companies.find((c) => c.nit === nit || c.correo === correoInstitucion)) {
      response.status(409).json({ message: 'La institución ya existe.' })
      return
    }
    if (db.users.find((u) => u.correo === adminCorreo || u.numeroDocumento === adminNumeroDocumento)) {
      response.status(409).json({ message: 'El usuario administrador ya existe.' })
      return
    }

    const company = await createCompany({
      nombre: institucion,
      nit,
      correo: correoInstitucion,
      telefono: telefonoInstitucion,
      direccion: direccionInstitucion,
      ciudad: ciudadInstitucion,
      tipo: 'academia',
      enabledModules: getDefaultModulesByType(),
      settings: getDefaultSettings(),
      activa: true,
      createdAt: new Date().toISOString(),
    })

    const adminUser = await createUser({
      companyId: company.id,
      nombreCompleto: adminNombreCompleto,
      tipoDocumento: adminTipoDocumento,
      numeroDocumento: adminNumeroDocumento,
      correo: adminCorreo,
      telefono: adminTelefono,
      cargo: 'Administrador principal',
      role: 'admin',
      activa: true,
      createdAt: new Date().toISOString(),
    })

    response.status(201).json({
      message: 'Institución y administrador creados correctamente.',
      company,
      admin: { id: adminUser.id, nombreCompleto: adminUser.nombreCompleto, correo: adminUser.correo, role: adminUser.role },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    console.error('[register-institution] Error:', message)
    if (message.includes('Server selection timed out') || message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT')) {
      response.status(503).json({ message: 'No se puede conectar a la base de datos. Verifica MongoDB Atlas (Network Access 0.0.0.0/0).', detail: message })
      return
    }
    respondServerError(response, error, 'Error interno al registrar la institución.')
  }
})

/** Intentos fallidos de PIN: 5 por documento y 20 por IP cada 15 minutos. */
const byDocument = createAttemptLimiter({ max: 5, windowMs: 15 * 60_000 })
const byIp = createAttemptLimiter({ max: 20, windowMs: 15 * 60_000 })

/**
 * POST /api/auth/login — ingreso por número de documento + PIN.
 * Body: { numeroDocumento, pin?, newPin? }
 *  - Sin PIN creado: responde { step: 'create-pin' }; se reenvía con `newPin`.
 *  - Con PIN: responde { step: 'pin' } si falta; con `pin` correcto, la sesión.
 * Los empleados de turnos entran con su documento de turnos (la empresa debe
 * haber abierto Horarios desde turnos al menos una vez).
 */
authRouter.post('/login', async (request, response) => {
  try {
    const numeroDocumento = String(request.body?.numeroDocumento ?? '').trim()
    const { pin, newPin } = request.body ?? {}
    if (!numeroDocumento) {
      response.status(400).json({ message: 'El número de documento es requerido.' })
      return
    }
    const now = Date.now()
    const ip = String(request.headers['x-forwarded-for'] ?? request.socket.remoteAddress ?? '').split(',')[0].trim()
    const wait = Math.max(byDocument.blockedFor(numeroDocumento, now), byIp.blockedFor(ip, now))
    if (wait > 0) {
      response.status(429).json({ code: 'TOO_MANY_ATTEMPTS', message: `Demasiados intentos. Espera ${Math.ceil(wait / 60_000)} min e intenta de nuevo.` })
      return
    }
    const denied = () => {
      byDocument.fail(numeroDocumento, now); byIp.fail(ip, now)
      response.status(401).json({ message: 'Documento o PIN incorrecto.' })
    }
    if (isReservedDocument(numeroDocumento)) { denied(); return }

    let db = await readDatabase()
    let user = db.users.find((candidate) => candidate.numeroDocumento === numeroDocumento && candidate.activa !== false)
    // Empleado de turnos que aún no tenía usuario en Horarios.
    if (!user) {
      user = (await staffUserForDocument(numeroDocumento)) ?? undefined
      if (user) db = await readDatabase()
    }
    if (!user || !user.activa) { denied(); return }

    const company = db.companies.find((c) => c.id === user!.companyId)
    if (company && company.activa === false) {
      response.status(403).json({ message: 'La institución asociada a tu cuenta está inactiva.' })
      return
    }
    // Empleado vinculado: su usuario de turnos debe seguir activo.
    if (user.externalUserId) {
      const tu = await readTurnosUser(user.externalUserId)
      if (!tu || tu.activa === false) { denied(); return }
    }

    // ── PIN ──
    if (await hasPin(user.id)) {
      if (pin === undefined || pin === null || pin === '') {
        response.json({ step: 'pin' })
        return
      }
      if (!isValidPin(String(pin)) || !(await checkPin(user.id, String(pin)))) { denied(); return }
    } else {
      if (newPin === undefined || newPin === null || newPin === '') {
        response.json({ step: 'create-pin', nombre: user.nombreCompleto.split(/\s+/)[0] ?? '' })
        return
      }
      const np = String(newPin)
      if (!isValidPin(np)) { response.status(400).json({ message: 'El PIN debe tener de 4 a 6 números.' }); return }
      if (isWeakPin(np)) { response.status(400).json({ message: 'Ese PIN es muy fácil (p. ej. 1111 o 1234). Elige otro.' }); return }
      await setPin(user.id, np)
    }
    byDocument.reset(numeroDocumento)

    // Solo tras un PIN válido (no revela nada a quien no lo tiene). Usuarios sin vínculo: sin cambios.
    const access = await horariosAccessFor(user.externalUserId)
    if (access.denied) {
      response.status(403).json(HORARIOS_DENIED)
      return
    }

    const token = signToken({ userId: user.id, companyId: user.companyId, role: user.role })

    response.json({
      token,
      user: {
        id: user.id,
        companyId: user.companyId,
        nombreCompleto: user.nombreCompleto,
        correo: user.correo,
        cargo: user.cargo,
        role: user.role,
        positionId: user.positionId,
        allowedModules: resolveAllowedModules(db, user),
        permissionLevels: resolvePermissionLevels(db, user),
      },
      accessLevel: access.level,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    console.error('[login] Error:', message)
    if (message.includes('Server selection timed out') || message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT')) {
      response.status(503).json({ message: 'No se puede conectar a la base de datos.', detail: message })
      return
    }
    respondServerError(response, error, 'Error interno al iniciar sesión.')
  }
})

/** GET /api/auth/member-invitations/:token — detalle de invitación (alumno a grupo). */
authRouter.get('/member-invitations/:token', async (request, response) => {
  const invitation = await findUserInvitationByToken(request.params.token)
  if (!invitation || invitation.status !== 'pendiente') {
    response.status(404).json({ message: 'El enlace de registro no es válido o ya fue utilizado.' })
    return
  }
  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    response.status(410).json({ message: 'El enlace de registro ha expirado.' })
    return
  }

  const db = await readDatabase()
  const company = db.companies.find((item) => item.id === invitation.companyId)
  const academicGroup = invitation.academicGroupId
    ? db.academicGroups.find((g) => g.id === invitation.academicGroupId)
    : undefined

  response.json({
    token: invitation.token,
    company: company ? { id: company.id, nombre: company.nombre } : null,
    academicGroup: academicGroup
      ? { id: academicGroup.id, nombre: academicGroup.nombre }
      : (invitation.academicGroupId ? { id: invitation.academicGroupId, nombre: invitation.academicGroupNombre ?? 'Grupo' } : null),
    cargo: invitation.cargo,
    role: invitation.role,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
  })
})

/** POST /api/auth/member-invitations/:token/complete — alumno se auto-registra. */
authRouter.post('/member-invitations/:token/complete', async (request, response) => {
  const invitation = await findUserInvitationByToken(request.params.token)
  if (!invitation || invitation.status !== 'pendiente') {
    response.status(404).json({ message: 'El enlace de registro no es válido o ya fue utilizado.' })
    return
  }
  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    response.status(410).json({ message: 'El enlace de registro ha expirado.' })
    return
  }

  const { nombreCompleto, tipoDocumento, numeroDocumento, correo, telefono } = request.body ?? {}
  if (!nombreCompleto || !tipoDocumento || !numeroDocumento || !correo) {
    response.status(400).json({ message: 'Faltan datos para completar el registro.' })
    return
  }

  const db = await readDatabase()
  if (db.users.find((u) => u.correo === correo || u.numeroDocumento === numeroDocumento)) {
    response.status(409).json({ message: 'El usuario ya existe.' })
    return
  }

  if (!invitation.academicGroupId) {
    response.status(400).json({ message: 'La invitación no corresponde a un grupo académico.' })
    return
  }

  const group = db.academicGroups.find((g) => g.id === invitation.academicGroupId && g.companyId === invitation.companyId)
  if (!group) {
    response.status(404).json({ message: 'El grupo de la invitación ya no existe.' })
    return
  }

  const student = await createUser({
    companyId: invitation.companyId,
    nombreCompleto,
    tipoDocumento,
    numeroDocumento,
    correo,
    telefono,
    cargo: 'Estudiante',
    role: 'estudiante',
    activa: true,
    estudiante: { fechaIngreso: new Date().toISOString() },
    createdAt: new Date().toISOString(),
  })

  if (!group.estudianteUserIds.includes(student.id)) {
    group.estudianteUserIds = [...group.estudianteUserIds, student.id]
    group.updatedAt = new Date().toISOString()
    await updateAcademicGroup(group)
  }

  invitation.invitedUserId = student.id
  await updateUserInvitation(invitation)

  response.status(201).json({
    message: `Registro completado. Quedaste asignado al grupo "${group.nombre}".`,
    user: { id: student.id, nombreCompleto: student.nombreCompleto, role: student.role, numeroDocumento: student.numeroDocumento },
    academicGroup: { id: group.id, nombre: group.nombre },
  })
})
