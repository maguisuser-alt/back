/**
 * Permisos por usuario (ADR 0006). Funciones PURAS: validan y aplican los
 * `User.accessOverrides` sobre lo que ya resuelve el cargo.
 *
 * Reglas:
 *  - Los admin ignoran los overrides.
 *  - `deny` gana sobre `grant`, el cargo y los módulos globales (trazabilidad).
 *  - `grant` solo surte efecto si la empresa tiene el módulo.
 *  - `levels[m] = 'none'` quita el módulo; otro valor sustituye el nivel por defecto.
 *  - Sin overrides el resultado es idéntico al de siempre.
 */
import type { AccessModule, AccessOverrides, PermissionLevel, User } from '../types.js'
import { ALL_ACCESS_MODULES } from '../types.js'

const LEVELS: readonly PermissionLevel[] = ['none', 'view', 'edit', 'full']
const MAX_ITEMS = 40

export type OverridesInput = {
  grant?: unknown
  deny?: unknown
  levels?: unknown
}

export type OverridesErrorCode = 'INVALID_MODULE' | 'INVALID_LEVEL' | 'GRANT_DENY_CONFLICT' | 'INVALID_BODY'

export type ValidatedOverrides =
  | { ok: true; grant: AccessModule[]; deny: AccessModule[]; levels: Partial<Record<AccessModule, PermissionLevel>>; isEmpty: boolean }
  | { ok: false; status: 400; code: OverridesErrorCode; message: string }

export function isAccessModule(value: unknown): value is AccessModule {
  return typeof value === 'string' && (ALL_ACCESS_MODULES as readonly string[]).includes(value)
}

function fail(code: OverridesErrorCode, message: string): ValidatedOverrides {
  return { ok: false, status: 400, code, message }
}

/** Valida y normaliza (sin repetidos, orden estable) el cuerpo de un PUT de permisos. */
export function validateOverrides(input: OverridesInput | null | undefined): ValidatedOverrides {
  const body = input ?? {}
  const lists: Record<'grant' | 'deny', AccessModule[]> = { grant: [], deny: [] }
  for (const key of ['grant', 'deny'] as const) {
    const raw = body[key]
    if (raw === undefined || raw === null) continue
    if (!Array.isArray(raw)) return fail('INVALID_BODY', `"${key}" debe ser una lista de módulos.`)
    if (raw.length > MAX_ITEMS) return fail('INVALID_BODY', `"${key}" admite como máximo ${MAX_ITEMS} elementos.`)
    for (const m of raw) {
      if (!isAccessModule(m)) return fail('INVALID_MODULE', `Módulo desconocido: ${String(m).slice(0, 60)}.`)
    }
    lists[key] = [...new Set(raw as AccessModule[])]
  }
  const levels: Partial<Record<AccessModule, PermissionLevel>> = {}
  const rawLevels = body.levels
  if (rawLevels !== undefined && rawLevels !== null) {
    if (typeof rawLevels !== 'object' || Array.isArray(rawLevels)) return fail('INVALID_BODY', '"levels" debe ser un objeto módulo → nivel.')
    const entries = Object.entries(rawLevels as Record<string, unknown>)
    if (entries.length > MAX_ITEMS) return fail('INVALID_BODY', `"levels" admite como máximo ${MAX_ITEMS} elementos.`)
    for (const [m, level] of entries) {
      if (!isAccessModule(m)) return fail('INVALID_MODULE', `Módulo desconocido: ${m.slice(0, 60)}.`)
      if (typeof level !== 'string' || !(LEVELS as readonly string[]).includes(level)) {
        return fail('INVALID_LEVEL', `Nivel no válido para ${m}. Usa none, view, edit o full.`)
      }
      levels[m] = level as PermissionLevel
    }
  }
  for (const m of lists.grant) {
    if (lists.deny.includes(m)) return fail('GRANT_DENY_CONFLICT', `${m} no puede estar permitido y quitado a la vez.`)
  }
  const isEmpty = lists.grant.length === 0 && lists.deny.length === 0 && Object.keys(levels).length === 0
  return { ok: true, grant: lists.grant, deny: lists.deny, levels, isEmpty }
}

/** ¿El usuario tiene overrides efectivos? (los admin nunca) */
export function hasOverrides(user: Pick<User, 'role' | 'accessOverrides'>): boolean {
  const o = user.accessOverrides
  if (!o || user.role === 'admin') return false
  return Boolean(o.grant?.length || o.deny?.length || (o.levels && Object.keys(o.levels).length))
}

/**
 * Aplica los overrides a la lista base de módulos.
 * `base` ya viene resuelta por el cargo; `companyModules` limita los `grant`.
 */
export function applyOverridesToModules(
  base: AccessModule[],
  overrides: AccessOverrides | undefined,
  companyModules: readonly AccessModule[],
): AccessModule[] {
  if (!overrides) return base
  const mods = [...base]
  for (const m of overrides.grant ?? []) {
    if (companyModules.includes(m) && !mods.includes(m)) mods.push(m)
  }
  const removed = new Set<AccessModule>(overrides.deny ?? [])
  for (const [m, level] of Object.entries(overrides.levels ?? {})) {
    if (level === 'none') removed.add(m as AccessModule)
  }
  return mods.filter((m) => !removed.has(m))
}

/** Sustituye en `levels` los niveles explícitos de los overrides (solo módulos permitidos). */
export function applyOverridesToLevels(
  levels: Record<string, PermissionLevel>,
  overrides: AccessOverrides | undefined,
  modules: readonly AccessModule[],
): Record<string, PermissionLevel> {
  if (!overrides?.levels) return levels
  const out = { ...levels }
  for (const [m, level] of Object.entries(overrides.levels)) {
    if (level && level !== 'none' && modules.includes(m as AccessModule)) out[m] = level
  }
  return out
}

/** Grants que la empresa no tiene (no surten efecto hasta que root habilite el módulo). */
export function ignoredGrants(overrides: AccessOverrides | null | undefined, companyModules: readonly AccessModule[]): AccessModule[] {
  return (overrides?.grant ?? []).filter((m) => !companyModules.includes(m))
}

export type ProductAccess = { enforced: false } | { enforced: true; allowed: false } | { enforced: true; allowed: true; level: 'view' | 'edit' | 'full' }

/**
 * Acceso a un producto externo (Tracer = 'trazabilidad', Horarios = 'academia').
 * Solo se exige lo EXPLÍCITO (ADR 0007): sin override para ese módulo, no se exige nada.
 */
export function productAccess(
  user: Pick<User, 'role' | 'accessOverrides'>,
  module: 'trazabilidad' | 'academia',
): ProductAccess {
  const o = user.accessOverrides
  if (user.role === 'admin' || !o) return { enforced: false }
  const denied = (o.deny ?? []).includes(module)
  const level = o.levels?.[module]
  if (!denied && level === undefined) return { enforced: false }
  if (denied || level === 'none') return { enforced: true, allowed: false }
  // `grant` o un nivel explícito válido: permitido con ese nivel (por defecto 'edit').
  return { enforced: true, allowed: true, level: level === 'view' || level === 'full' ? level : 'edit' }
}
