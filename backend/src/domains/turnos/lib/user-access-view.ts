/**
 * Vista de permisos de un usuario para GET/PUT /users/:id/access (función pura).
 */
import type { AccessModule, AccessOverrides, Company, DatabaseSchema, PermissionLevel, Position, ProductAccessView, User, UserAccessView } from '../types.js'
import { getDefaultModulesByType, resolveAllowedModules, resolveBaseAllowedModules, resolveBasePermissionLevels, resolvePermissionLevels } from './access.js'
import { ignoredGrants, productAccess, type ProductAccess } from './access-overrides.js'

/** Forma del contrato (§5.4): `level` siempre presente; si está denegado se informa 'view'. */
function toView(access: ProductAccess): ProductAccessView {
  if (!access.enforced) return { enforced: false }
  if (!access.allowed) return { enforced: true, allowed: false, level: 'view' }
  return { enforced: true, allowed: true, level: access.level }
}

export function buildUserAccessView(params: { user: User; company: Company | null; position: Position | null; actor: Pick<User, 'id' | 'role'> }): UserAccessView {
  const { user, company, position, actor } = params
  const db = { companies: company ? [company] : [], positions: position ? [position] : [], users: [user] } as unknown as DatabaseSchema
  const companyModules: AccessModule[] = company?.enabledModules ?? getDefaultModulesByType(company?.tipo ?? 'empresa')
  const baseModules = resolveBaseAllowedModules(db, user)
  const base = { allowedModules: baseModules, permissionLevels: resolveBasePermissionLevels(db, user, baseModules) as Record<string, PermissionLevel> }
  const effective = { allowedModules: resolveAllowedModules(db, user), permissionLevels: resolvePermissionLevels(db, user) }
  const overrides: AccessOverrides | null = user.accessOverrides ?? null
  const view: UserAccessView = {
    userId: user.id,
    nombreCompleto: user.nombreCompleto,
    role: user.role,
    cargo: user.cargo,
    ...(user.positionId ? { positionId: user.positionId } : {}),
    companyModules,
    base,
    overrides,
    effective,
    enforcedProducts: { trazabilidad: toView(productAccess(user, 'trazabilidad')), academia: toView(productAccess(user, 'academia')) },
    editable: true,
  }
  if (actor.id === user.id) { view.editable = false; view.notEditableReason = 'SELF' }
  else if (user.role === 'admin') { view.editable = false; view.notEditableReason = 'TARGET_IS_ADMIN' }
  const ignored = ignoredGrants(overrides, companyModules)
  if (ignored.length) view.ignored = ignored
  return view
}
