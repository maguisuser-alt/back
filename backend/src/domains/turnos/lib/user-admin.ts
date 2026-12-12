/**
 * Reglas para administrar usuarios de una empresa (activar / desactivar) y
 * limpieza de datos sensibles antes de enviarlos al navegador.
 */
import type { AccessModule, CompanyType, User, UserRole } from '../types.js'
import { rolesByCompanyType } from '../types.js'

/** Módulos que dan "opciones de admin" sobre los usuarios (por cargo). */
export const USER_ADMIN_MODULES: AccessModule[] = ['editar-empleados', 'eliminar-empleados']

/**
 * ¿Puede `actor` activar/desactivar usuarios de su empresa?
 * Sí si es admin, o si su cargo le da módulos de administración de empleados.
 */
export function canManageUsers(actor: Pick<User, 'role'>, allowedModules: readonly string[]): boolean {
  return actor.role === 'admin' || USER_ADMIN_MODULES.some((m) => allowedModules.includes(m))
}

export type StatusChangeCheck = { ok: true } | { ok: false; status: number; message: string }

/**
 * Valida un cambio de estado de `target` hecho por `actor`:
 *  - nadie se desactiva a sí mismo;
 *  - solo un admin puede cambiar el estado de otro admin;
 *  - no se puede desactivar al último admin activo de la empresa.
 * `activeAdmins` = admins activos de la empresa (incluye a `target` si lo es).
 */
export function checkStatusChange(params: {
  actor: Pick<User, 'id' | 'role'> | 'root'
  target: Pick<User, 'id' | 'role' | 'activa'>
  activa: boolean
  activeAdmins: number
}): StatusChangeCheck {
  const { actor, target, activa, activeAdmins } = params
  if (actor !== 'root') {
    if (actor.id === target.id) return { ok: false, status: 403, message: 'No puedes cambiar el estado de tu propia cuenta.' }
    if (target.role === 'admin' && actor.role !== 'admin') {
      return { ok: false, status: 403, message: 'Solo un administrador puede activar o desactivar a otro administrador.' }
    }
  }
  const targetIsActiveAdmin = target.role === 'admin' && target.activa !== false
  if (!activa && targetIsActiveAdmin && activeAdmins <= 1) {
    return { ok: false, status: 409, message: 'No se puede desactivar al único administrador activo de la empresa. Asigna otro administrador primero.' }
  }
  return { ok: true }
}

/**
 * Usuario sin datos sensibles: sin hash de contraseña, sin descriptores
 * faciales ni credenciales biométricas (antes viajaban completos a cualquier
 * usuario que abría la gestión). Se deja un resumen del estado biométrico.
 */
export function publicUser(u: User): Omit<User, 'passwordHash' | 'faceDescriptor' | 'biometric' | 'faceProfile'> & {
  tienePassword: boolean
  faceRegistered: boolean
  faceEstado?: string
} {
  const { passwordHash, faceDescriptor, biometric, faceProfile, ...rest } = u
  void biometric
  return {
    ...rest,
    activa: u.activa !== false,
    tienePassword: Boolean(passwordHash),
    faceRegistered: Boolean(faceDescriptor?.length || faceProfile?.faceDescriptors?.length),
    ...(faceProfile?.estado ? { faceEstado: faceProfile.estado } : {}),
  }
}

export type RoleChangeCheck =
  | { ok: true; changed: boolean }
  | { ok: false; status: number; code: 'INVALID_ROLE' | 'SELF_ROLE' | 'LAST_ADMIN'; message: string }

/**
 * Valida un cambio de `role` hecho por `actor` (PATCH /users/:id):
 *  - el rol debe existir para el tipo de empresa (INVALID_ROLE, 400);
 *  - nadie cambia su propio rol (SELF_ROLE, 403);
 *  - no se degrada al último admin activo (LAST_ADMIN, 409).
 * Pedir el mismo rol que ya tiene no cambia nada (los frontends lo reenvían al editar).
 * `activeAdmins` = admins activos de la empresa (incluye a `target` si lo es).
 */
export function checkRoleChange(params: {
  actor: Pick<User, 'id'> | 'root'
  target: Pick<User, 'id' | 'role' | 'activa'>
  newRole: unknown
  companyType: CompanyType
  activeAdmins: number
}): RoleChangeCheck {
  const { actor, target, newRole, companyType, activeAdmins } = params
  const valid = rolesByCompanyType[companyType] ?? rolesByCompanyType.empresa
  if (typeof newRole !== 'string' || !valid.includes(newRole as UserRole)) {
    return { ok: false, status: 400, code: 'INVALID_ROLE', message: `Rol no válido. Usa uno de: ${valid.join(', ')}.` }
  }
  if (newRole === target.role) return { ok: true, changed: false }
  if (actor !== 'root' && actor.id === target.id) {
    return { ok: false, status: 403, code: 'SELF_ROLE', message: 'No puedes cambiar tu propio rol.' }
  }
  if (target.role === 'admin' && target.activa !== false && activeAdmins <= 1) {
    return { ok: false, status: 409, code: 'LAST_ADMIN', message: 'No se puede quitar el rol de administrador al único administrador activo.' }
  }
  return { ok: true, changed: true }
}

export type AccessEditCheck =
  | { ok: true }
  | { ok: false; status: number; code: 'FORBIDDEN' | 'SELF_EDIT' | 'TARGET_IS_ADMIN'; message: string }

/** Reglas de PUT /users/:id/access: solo admin, nunca a uno mismo ni a otro admin. */
export function checkAccessEdit(params: { actor: Pick<User, 'id' | 'role'>; target: Pick<User, 'id' | 'role'> }): AccessEditCheck {
  const { actor, target } = params
  if (actor.role !== 'admin') return { ok: false, status: 403, code: 'FORBIDDEN', message: 'Solo un administrador puede cambiar permisos.' }
  if (actor.id === target.id) return { ok: false, status: 403, code: 'SELF_EDIT', message: 'No puedes cambiar tus propios permisos.' }
  if (target.role === 'admin') {
    return { ok: false, status: 409, code: 'TARGET_IS_ADMIN', message: 'Los administradores tienen acceso total. Cambia su rol si necesitas limitarlo.' }
  }
  return { ok: true }
}
