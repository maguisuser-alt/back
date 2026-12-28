import { createHash } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from '@simplewebauthn/server'
import {
  clearFaceFails, faceLocked, isFaceDescriptor, loginMethods, loginVerificationRequired, matchFace,
  readPendingLogin, recordFaceFail, signPendingLogin, storedFaceDescriptors,
} from '../lib/login-verification.js'
import { encodeUserId, originsFor, rpID, rpIdFromOrigin, rpName, toStoredCredential, toWebAuthnCredential } from '../lib/webauthn-shared.js'
import { signToken, verifyToken } from '../lib/auth.js'
import { KLOCK_DENIED, klockEntryDenied } from '../lib/klock-entry.js'
import { closeSession, openSession, resolveSessionLimit, touchSession } from '../lib/user-sessions.js'
import { getServerRouting } from '../../../core/server-routing.js'
import { requireAuth } from '../middleware/auth.js'
import { getCompaniesCollection, getPositionsCollection, getUsersCollection } from '../lib/mongodb.js'
import { getDefaultModulesByType, getDefaultSettings, resolveAllowedModules, resolvePermissionLevels } from '../lib/access.js'
import { hasOverrides } from '../lib/access-overrides.js'
import {
  createCompany,
  createUser,
  findUserInvitationByToken,
  readDatabase,
  readLocalUser,
  updateUserLocal,
  updateAcademicGroup,
  updateUserInvitation,
} from '../lib/database.js'
import type { Company, CompanyType, DatabaseSchema, Position, User } from '../types.js'
import { respondServerError } from '../../../core/errors.js'
import { sessionBranding } from '../lib/branding.js'

export const authRouter = Router()

authRouter.post('/register-company', async (request, response) => {
  try {
    const {
      empresa,
      nit,
      correoEmpresa,
      telefonoEmpresa,
      direccionEmpresa,
      ciudadEmpresa,
      tipo,
      adminNombreCompleto,
      adminCorreo,
      adminTelefono,
      adminTipoDocumento,
      adminNumeroDocumento,
    } = request.body ?? {}

    if (
      !empresa ||
      !nit ||
      !correoEmpresa ||
      !adminNombreCompleto ||
      !adminCorreo ||
      !adminTelefono ||
      !adminTipoDocumento ||
      !adminNumeroDocumento
    ) {
      response.status(400).json({ message: 'Faltan datos para registrar la empresa.' })
      return
    }

    const companyType: CompanyType = tipo === 'academia' ? 'academia' : 'empresa'

    const db = await readDatabase()
    const duplicatedCompany = db.companies.find(
      (company) => company.nit === nit || company.correo === correoEmpresa,
    )

    if (duplicatedCompany) {
      response.status(409).json({ message: 'La empresa ya existe.' })
      return
    }

    const duplicatedAdmin = db.users.find(
      (user) =>
        user.correo === adminCorreo ||
        user.numeroDocumento === adminNumeroDocumento,
    )

    if (duplicatedAdmin) {
      response.status(409).json({ message: 'El usuario administrador ya existe.' })
      return
    }

    const company = await createCompany({
      nombre: empresa,
      nit,
      correo: correoEmpresa,
      telefono: telefonoEmpresa,
      direccion: direccionEmpresa,
      ciudad: ciudadEmpresa,
      tipo: companyType,
      enabledModules: getDefaultModulesByType(companyType),
      settings: getDefaultSettings(companyType),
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
      message: 'Empresa y administrador creados correctamente.',
      company,
      admin: {
        id: adminUser.id,
        nombreCompleto: adminUser.nombreCompleto,
        correo: adminUser.correo,
        role: adminUser.role,
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    console.error('[register-company] Error:', message)

    if (message.includes('Server selection timed out') || message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT')) {
      response.status(503).json({
        message: 'No se puede conectar a la base de datos. Verifica que MongoDB Atlas tenga la IP de Render en Network Access (0.0.0.0/0).',
        detail: message,
      })
      return
    }

    respondServerError(response, error, 'Error interno al registrar empresa.')
  }
})

/** Abre la sesión (con límite de dispositivos) y arma la respuesta de ingreso. */
async function completeLogin(db: DatabaseSchema, user: User, company: Company | undefined, ua: string | undefined) {
  const limit = resolveSessionLimit(user.maxSessions, company?.maxSessionsPerUser)
  let sid: string | undefined
  let sessionsClosed = 0
  try {
    const opened = await openSession({ userId: user.id, companyId: user.companyId, ua, limit })
    sid = opened.sid
    sessionsClosed = opened.closed
  } catch (err) {
    // Sin registro de sesión no se puede aplicar un límite: solo se deja pasar si no hay límite.
    if (limit > 0) throw err
  }
  const token = signToken({ userId: user.id, companyId: user.companyId, role: user.role, ...(sid ? { sid } : {}) })
  return {
    token,
    ...(sessionsClosed ? { sessionsClosed } : {}),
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
      // Solo cuando aplica: así los usuarios sin overrides reciben exactamente lo de siempre.
      ...(hasOverrides(user) ? { accessOverridden: true } : {}),
    },
  }
}

/**
 * Carga lo necesario para un paso de verificación: el token de paso válido y
 * el usuario/empresa aún habilitados para entrar. Responde el error y devuelve
 * null si algo no cuadra.
 */
async function loadPending(request: Request, response: Response) {
  const pending = readPendingLogin(request.body?.pendingToken)
  if (!pending) {
    response.status(401).json({ code: 'VERIFY_EXPIRED', message: 'La verificación venció. Vuelve a ingresar tu documento.' })
    return null
  }
  const db = await readDatabase()
  const user = db.users.find((u) => u.id === pending.userId)
  const company = db.companies.find((c) => c.id === user?.companyId)
  if (!user || user.activa === false || (company && company.activa === false)) {
    response.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario o tu empresa están desactivados.' })
    return null
  }
  const position = user.positionId ? db.positions.find((p) => p.id === user.positionId && p.companyId === user.companyId) : undefined
  if (klockEntryDenied(user, position)) { response.status(403).json(KLOCK_DENIED); return null }
  return { db, user, company }
}

/**
 * POST /auth/login/verify/options { pendingToken }
 * Opciones de WebAuthn: autenticar con la huella registrada o, si la persona no
 * tiene rostro ni huella todavía, registrar su huella.
 */
authRouter.post('/login/verify/options', async (request, response) => {
  try {
    const ctx = await loadPending(request, response)
    if (!ctx) return
    const user = (await readLocalUser(ctx.user.id)) ?? ctx.user
    const methods = loginMethods(user)
    const rp = rpIdFromOrigin(request.headers.origin, user.biometric?.pendingRpId ?? rpID)
    if (methods.biometric) {
      const options = await generateAuthenticationOptions({
        rpID: rp, timeout: 60000, userVerification: 'preferred',
        allowCredentials: user.biometric!.credentials.map((c) => ({ id: c.id, transports: c.transports as WebAuthnCredential['transports'] })),
      })
      user.biometric = { ...user.biometric!, loginChallenge: options.challenge, loginChallengeKind: 'authenticate', pendingRpId: rp }
      await updateUserLocal(user)
      response.json({ mode: 'authenticate', options })
      return
    }
    if (methods.face) {
      response.status(400).json({ code: 'USE_FACE', message: 'Tienes registrado tu rostro: verifica con la cámara.' })
      return
    }
    const options = await generateRegistrationOptions({
      rpName, rpID: rp, userID: encodeUserId(user.id),
      userName: user.numeroDocumento || user.correo || user.id, userDisplayName: user.nombreCompleto,
      timeout: 60000, attestationType: 'none',
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'preferred' },
    })
    user.biometric = { credentials: [], loginChallenge: options.challenge, loginChallengeKind: 'register', pendingRpId: rp }
    await updateUserLocal(user)
    response.json({ mode: 'register', options })
  } catch (error) { respondServerError(response, error, 'No fue posible preparar la verificación.') }
})

/** POST /auth/login/verify/biometric { pendingToken, responseJSON } → sesión. */
authRouter.post('/login/verify/biometric', async (request, response) => {
  try {
    const ctx = await loadPending(request, response)
    if (!ctx) return
    const user = (await readLocalUser(ctx.user.id)) ?? ctx.user
    const bio = user.biometric
    const responseJSON = request.body?.responseJSON
    if (!responseJSON || !bio?.loginChallenge) {
      response.status(400).json({ message: 'No hay una verificación pendiente. Vuelve a intentarlo.' })
      return
    }
    const rp = bio.pendingRpId ?? rpID
    try {
      if (bio.loginChallengeKind === 'register') {
        if (loginMethods(user).face || bio.credentials.length) { response.status(400).json({ message: 'Ya tienes un método registrado.' }); return }
        const v = await verifyRegistrationResponse({ response: responseJSON as RegistrationResponseJSON, expectedChallenge: bio.loginChallenge, expectedOrigin: originsFor(responseJSON), expectedRPID: rp, requireUserVerification: false })
        if (!v.verified || !v.registrationInfo) throw new Error('credencial no verificada')
        user.biometric = { credentials: [toStoredCredential(v.registrationInfo.credential)], pendingRpId: rp }
      } else {
        const cred = bio.credentials.find((c) => c.id === (responseJSON as { id?: string }).id)
        if (!cred) { response.status(400).json({ message: 'Esa huella no está registrada para tu usuario.' }); return }
        const v = await verifyAuthenticationResponse({ response: responseJSON as AuthenticationResponseJSON, expectedChallenge: bio.loginChallenge, expectedOrigin: originsFor(responseJSON), expectedRPID: rp, credential: toWebAuthnCredential(cred), requireUserVerification: false })
        if (!v.verified) throw new Error('huella no verificada')
        cred.counter = v.authenticationInfo.newCounter
        user.biometric = { ...bio, loginChallenge: undefined, loginChallengeKind: undefined }
      }
    } catch (err) {
      user.biometric = { ...bio, loginChallenge: undefined, loginChallengeKind: undefined }
      await updateUserLocal(user)
      response.status(401).json({ code: 'VERIFY_FAILED', message: `No se pudo verificar tu huella: ${err instanceof Error ? err.message : 'error'}` })
      return
    }
    await updateUserLocal(user)
    response.json(await completeLogin(ctx.db, ctx.user, ctx.company, request.headers['user-agent']))
  } catch (error) { respondServerError(response, error, 'No fue posible verificar tu huella.') }
})

/**
 * POST /auth/login/verify/face { pendingToken, faceDescriptor, imageBase64? } → sesión.
 * Compara con los rostros registrados; si no tiene ninguno (ni huella), lo registra.
 */
authRouter.post('/login/verify/face', async (request, response) => {
  try {
    const ctx = await loadPending(request, response)
    if (!ctx) return
    const descriptor = request.body?.faceDescriptor
    if (!isFaceDescriptor(descriptor)) { response.status(400).json({ message: 'No se detectó un rostro válido. Vuelve a intentarlo con mejor luz.' }); return }
    const user = (await readLocalUser(ctx.user.id)) ?? ctx.user
    const locked = faceLocked(user.id)
    if (locked) { response.status(429).json({ code: 'FACE_LOCKED', message: `Demasiados intentos. Intenta de nuevo en ${Math.ceil(locked / 60000)} min o usa tu huella.` }); return }
    const methods = loginMethods(user)
    if (!methods.face) {
      if (methods.biometric) { response.status(400).json({ code: 'USE_BIOMETRIC', message: 'Tienes registrada tu huella: verifica con ella.' }); return }
      // Primer ingreso: se registra el rostro.
      const now = new Date().toISOString()
      user.faceDescriptor = descriptor
      user.faceRegisteredAt = now
      user.allowFaceReRegister = false
      user.faceProfile = { faceDescriptors: [{ descriptor, registeredAt: now, angulo: 'frente' }], registeredAt: now, verificationCount: 0, failedAttempts: 0, estado: 'activo', requiereReRegistro: false }
      await updateUserLocal(user)
      response.json({ ...(await completeLogin(ctx.db, ctx.user, ctx.company, request.headers['user-agent'])), faceEnrolled: true })
      return
    }
    const result = matchFace(storedFaceDescriptors(user), descriptor)
    if (!result.matched) {
      recordFaceFail(user.id)
      response.status(401).json({ code: 'FACE_MISMATCH', message: 'El rostro no coincide con el registrado. Vuelve a intentarlo.' })
      return
    }
    clearFaceFails(user.id)
    if (user.faceProfile) {
      user.faceProfile = { ...user.faceProfile, lastVerifiedAt: new Date().toISOString(), verificationCount: (user.faceProfile.verificationCount ?? 0) + 1 }
      await updateUserLocal(user)
    }
    response.json(await completeLogin(ctx.db, ctx.user, ctx.company, request.headers['user-agent']))
  } catch (error) { respondServerError(response, error, 'No fue posible verificar tu rostro.') }
})

authRouter.post('/login', async (request, response) => {
  try {
    const { numeroDocumento } = request.body ?? {}

    if (!numeroDocumento) {
      response.status(400).json({ message: 'El numero de documento es requerido.' })
      return
    }

    const db = await readDatabase()
    const user = db.users.find((candidate) => candidate.numeroDocumento === numeroDocumento)

    if (!user) {
      response.status(401).json({ message: 'Documento no autorizado.' })
      return
    }
    // `activa` ausente (usuarios antiguos) cuenta como activo, igual que en el
    // resto del sistema; antes `!user.activa` bloqueaba a esos usuarios.
    if (user.activa === false) {
      response.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario está desactivado. Contacta al administrador de tu empresa.' })
      return
    }

    // Verifica que la empresa esté activa
    const company = db.companies.find((c) => c.id === user.companyId)
    if (company && company.activa === false) {
      response.status(403).json({ message: 'La empresa asociada a tu cuenta está inactiva. Contacta al administrador del sistema.' })
      return
    }

    // Permiso "Acceso a Klock" del cargo (los demás entran a Horarios por fuera de Klock).
    const userPosition = user.positionId ? db.positions.find((p) => p.id === user.positionId && p.companyId === user.companyId) : undefined
    if (klockEntryDenied(user, userPosition)) {
      response.status(403).json(KLOCK_DENIED)
      return
    }

    // Rostro o huella exigidos por la empresa: la sesión se abre después de verificar.
    if (loginVerificationRequired(user, company)) {
      const methods = loginMethods(user)
      response.json({
        verificationRequired: true,
        pendingToken: signPendingLogin({ userId: user.id, companyId: user.companyId }),
        methods,
        // Sin rostro ni huella registrados: los registra en este paso (primer ingreso).
        enroll: !methods.face && !methods.biometric,
        user: { nombreCompleto: user.nombreCompleto },
      })
      return
    }

    response.json(await completeLogin(db, user, company, request.headers['user-agent']))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    console.error('[login] Error:', message)

    if (message.includes('Server selection timed out') || message.includes('ECONNREFUSED') || message.includes('ETIMEDOUT')) {
      response.status(503).json({
        message: 'No se puede conectar a la base de datos.',
        detail: message,
      })
      return
    }

    respondServerError(response, error, 'Error interno al iniciar sesión.')
  }
})

/**
 * GET /api/auth/session
 * Permisos ACTUALES del usuario (módulos, niveles, rol) y de su empresa
 * (módulos habilitados, estado). El frontend lo consulta cada pocos segundos y
 * al volver a la pestaña: así lo que el root o el admin cambian se refleja sin
 * volver a iniciar sesión. `version` cambia cuando cambia cualquier permiso.
 * Consultas puntuales (no lee toda la base) para que sea barato.
 */
authRouter.get('/session', requireAuth, async (request, response) => {
  try {
    const { userId, companyId } = request.authUser!
    const [usersCol, companiesCol, positionsCol] = await Promise.all([
      getUsersCollection(), getCompaniesCollection(), getPositionsCollection(),
    ])
    const user = await usersCol.findOne({ id: userId } as never, { projection: { _id: 0 } }) as User | null
    if (!user || user.activa === false) {
      response.status(401).json({ code: 'USER_INACTIVE', message: 'Tu usuario fue desactivado. Contacta al administrador de tu empresa.' })
      return
    }
    const company = await companiesCol.findOne({ id: user.companyId || companyId } as never, { projection: { _id: 0 } }) as Company | null
    if (company && company.activa === false) {
      response.status(403).json({ code: 'COMPANY_INACTIVE', message: 'Tu empresa está inactiva. Contacta al administrador del sistema.' })
      return
    }
    const position = user.positionId
      ? await positionsCol.findOne({ id: user.positionId } as never, { projection: { _id: 0 } }) as Position | null
      : null
    if (klockEntryDenied(user, position)) {
      response.status(403).json(KLOCK_DENIED)
      return
    }
    // Mini "base de datos" con lo justo para resolver permisos.
    const db = { companies: company ? [company] : [], positions: position ? [position] : [], users: [user] } as unknown as DatabaseSchema
    const allowedModules = resolveAllowedModules(db, user)
    const permissionLevels = resolvePermissionLevels(db, user)
    const payload = {
      user: {
        id: user.id,
        companyId: user.companyId,
        nombreCompleto: user.nombreCompleto,
        correo: user.correo,
        cargo: user.cargo,
        role: user.role,
        positionId: user.positionId,
        allowedModules,
        permissionLevels,
        ...(hasOverrides(user) ? { accessOverridden: true } : {}),
      },
      company: company
        ? { id: company.id, nombre: company.nombre, tipo: company.tipo, activa: company.activa !== false, enabledModules: company.enabledModules ?? [], branding: sessionBranding(company.branding) }
        : null,
    }
    const version = createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12)
    if (request.authUser!.sid) touchSession(request.authUser!.sid)
    response.setHeader('Cache-Control', 'no-store')
    // routing: servidor elegido por el root; la app cambia de servidor en el siguiente sondeo (≈10 s).
    response.json({ ...payload, version, routing: { preferred: (await getServerRouting()).preferred } })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Error desconocido'
    respondServerError(response, error, 'No se pudo leer la sesión.')
  }
})

/**
 * POST /api/auth/logout — cierra la sesión de este dispositivo (libera un cupo
 * del límite de dispositivos). Sin token o con token viejo no hace nada.
 */
authRouter.post('/logout', async (request, response) => {
  const authorization = request.headers.authorization
  if (authorization?.startsWith('Bearer ')) {
    try {
      const { sid } = verifyToken(authorization.slice(7))
      if (sid) await closeSession(sid)
    } catch { /* token vencido o inválido: nada que cerrar */ }
  }
  response.json({ ok: true })
})

authRouter.get('/member-invitations/:token', async (request, response) => {
  const invitation = await findUserInvitationByToken(request.params.token)

  if (!invitation || invitation.status !== 'pendiente') {
    response.status(404).json({ message: 'El enlace de registro no es valido o ya fue utilizado.' })
    return
  }

  // Verifica expiración (1 hora)
  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    response.status(410).json({ message: 'El enlace de registro ha expirado. Solicita uno nuevo al administrador.' })
    return
  }

  const db = await readDatabase()
  const company = db.companies.find((item) => item.id === invitation.companyId)
  const position = invitation.positionId ? db.positions.find((item) => item.id === invitation.positionId) : undefined
  const academicGroup = invitation.academicGroupId
    ? db.academicGroups.find((g) => g.id === invitation.academicGroupId)
    : undefined

  response.json({
    token: invitation.token,
    company: company
      ? {
          id: company.id,
          nombre: company.nombre,
        }
      : null,
    position: position
      ? {
          id: position.id,
          nombre: position.nombre,
        }
      : null,
    academicGroup: academicGroup
      ? { id: academicGroup.id, nombre: academicGroup.nombre }
      : (invitation.academicGroupId ? { id: invitation.academicGroupId, nombre: invitation.academicGroupNombre ?? 'Grupo' } : null),
    cargo: invitation.cargo,
    role: invitation.role,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
  })
})

authRouter.post('/member-invitations/:token/complete', async (request, response) => {
  const invitation = await findUserInvitationByToken(request.params.token)

  if (!invitation || invitation.status !== 'pendiente') {
    response.status(404).json({ message: 'El enlace de registro no es valido o ya fue utilizado.' })
    return
  }

  // Verifica expiración
  if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
    response.status(410).json({ message: 'El enlace de registro ha expirado. Solicita uno nuevo al administrador.' })
    return
  }

  const { nombreCompleto, tipoDocumento, numeroDocumento, correo, telefono } = request.body ?? {}

  if (!nombreCompleto || !tipoDocumento || !numeroDocumento || !correo || !telefono) {
    response.status(400).json({ message: 'Faltan datos para completar el registro.' })
    return
  }

  const db = await readDatabase()
  const duplicatedUser = db.users.find(
    (user) => user.correo === correo || user.numeroDocumento === numeroDocumento,
  )

  if (duplicatedUser) {
    response.status(409).json({ message: 'El usuario ya existe.' })
    return
  }

  // ── Invitación académica: alumno se une a un grupo ─────────────────────────
  if (invitation.academicGroupId) {
    const group = db.academicGroups.find(
      (g) => g.id === invitation.academicGroupId && g.companyId === invitation.companyId,
    )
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

    // Agrega el alumno al grupo (sin duplicar)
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
    return
  }

  // ── Invitación de empresa (requiere cargo/position) ────────────────────────
  const position = db.positions.find(
    (item) =>
      item.id === invitation.positionId &&
      item.companyId === invitation.companyId,
  )

  if (!position) {
    response.status(404).json({ message: 'El cargo asignado en la invitacion no existe.' })
    return
  }

  const user = await createUser({
    companyId: invitation.companyId,
    nombreCompleto,
    tipoDocumento,
    numeroDocumento,
    correo,
    telefono,
    cargo: invitation.cargo,
    role: invitation.role,
    positionId: invitation.positionId,
    activa: true,
    createdAt: new Date().toISOString(),
  })

  // El link sigue activo (pendiente) hasta que expire — permite múltiples registros
  // Solo registra el último usuario que lo usó
  invitation.invitedUserId = user.id
  await updateUserInvitation(invitation)

  response.status(201).json({
    message: 'Registro completado correctamente.',
    user: {
      id: user.id,
      nombreCompleto: user.nombreCompleto,
      cargo: user.cargo,
      role: user.role,
      numeroDocumento: user.numeroDocumento,
    },
  })
})
