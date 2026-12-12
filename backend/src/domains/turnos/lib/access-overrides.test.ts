import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AccessModule, DatabaseSchema, PermissionLevel, User, UserRole } from '../types.js'
import { defaultPermissionsByRole } from '../types.js'
import { getDefaultModulesByType, resolveAllowedModules, resolvePermissionLevels, resolveBaseAllowedModules } from './access.ts'
import { applyOverridesToLevels, applyOverridesToModules, hasOverrides, ignoredGrants, productAccess, validateOverrides } from './access-overrides.ts'

// ── Oráculo: copia literal de las funciones de ANTES de los overrides ──
function oracleModules(db: DatabaseSchema, user: User): AccessModule[] {
  const company = db.companies.find((c) => c.id === user.companyId)
  const companyType = company?.tipo ?? 'empresa'
  const companyModules = company?.enabledModules ?? getDefaultModulesByType(companyType)

  // Admin: todos los módulos habilitados de la empresa
  if (user.role === 'admin') {
    return companyModules
  }

  // Permisos específicos del cargo (si están definidos)
  const position = user.positionId
    ? db.positions.find((item) => item.id === user.positionId && item.companyId === user.companyId)
    : undefined

  if (position?.permissions?.length) {
    // Intersección: solo permisos del cargo que la empresa tiene habilitados
    const posResolved = position.permissions.filter((m) => companyModules.includes(m))

    // Módulos globales: siempre incluidos si la empresa los tiene
    const globalModules: AccessModule[] = ['trazabilidad']
    for (const gm of globalModules) {
      if (companyModules.includes(gm) && !posResolved.includes(gm)) {
        posResolved.push(gm)
      }
    }

    return posResolved
  }

  // Permisos por defecto del rol según tipo de empresa
  const roleDefaults = defaultPermissionsByRole[user.role]
  const defaults = companyType === 'academia' ? roleDefaults.academia : roleDefaults.empresa

  // Intersección con módulos habilitados de la empresa
  const resolved = defaults.filter((m) => companyModules.includes(m))

  // Módulos globales: si la empresa los tiene habilitados, todos los usuarios los ven
  const globalModules: AccessModule[] = ['trazabilidad']
  for (const gm of globalModules) {
    if (companyModules.includes(gm) && !resolved.includes(gm)) {
      resolved.push(gm)
    }
  }

  return resolved
}

/**
 * Resuelve los niveles de permiso (none/view/edit/full) para cada módulo del usuario.
 * - Admin: siempre 'full'
 * - Supervisor: 'edit' (puede aprobar/rechazar) 
 * - Operativo: 'view' (solo ver y marcar asistencia)
 * - Custom: según permissionLevels del cargo
 */
function oracleLevels(db: DatabaseSchema, user: User): Record<string, PermissionLevel> {
  const modules = oracleModules(db, user)
  const levels: Record<string, PermissionLevel> = {}

  // Admin: full en todo
  if (user.role === 'admin') {
    for (const m of modules) levels[m] = 'full'
    return levels
  }

  // Si el cargo tiene permissionLevels definidos, usarlos
  const position = user.positionId
    ? db.positions.find((item) => item.id === user.positionId && item.companyId === user.companyId)
    : undefined

  const isSup = user.role === 'supervisor' || Boolean(user.cargo?.toLowerCase().includes('supervisor'))

  for (const m of modules) {
    if (position?.permissionLevels?.[m]) {
      levels[m] = position.permissionLevels[m] as PermissionLevel
    } else {
      // Defaults por rol:
      // - configuracion: solo admin tiene full
      // - geolocalizacion, permisos-ausencias: supervisor edit, otros view
      // - turnos-fijos, biometria-facial: todos al menos view
      if (m === 'configuracion') {
        levels[m] = 'view'
      } else if (['geolocalizacion', 'permisos-ausencias', 'horas-extras-recargos', 'facturacion'].includes(m)) {
        levels[m] = isSup ? 'edit' : 'view'
      } else if (['informes'].includes(m)) {
        levels[m] = 'view'
      } else {
        levels[m] = isSup ? 'edit' : 'view'
      }
    }
  }

  return levels
}


// ── Escenarios ──
const ROLES: UserRole[] = ['admin', 'supervisor', 'operativo', 'docente', 'estudiante']

function makeDb(opts: { tipo: 'empresa' | 'academia'; modules?: AccessModule[] | 'default'; position?: 'none' | 'perms' | 'permsLevels' }): DatabaseSchema {
  const enabledModules = opts.modules === 'default' || opts.modules === undefined ? getDefaultModulesByType(opts.tipo) : opts.modules
  const positions = opts.position === 'perms'
    ? [{ id: 'p1', companyId: 'c1', nombre: 'Cargo', permissions: ['dashboard', 'geolocalizacion', 'informes'] as AccessModule[], activa: true, createdAt: '' }]
    : opts.position === 'permsLevels'
      ? [{ id: 'p1', companyId: 'c1', nombre: 'Cargo', permissions: ['dashboard', 'turnos-fijos', 'configuracion'] as AccessModule[], permissionLevels: { 'turnos-fijos': 'full' as PermissionLevel }, activa: true, createdAt: '' }]
      : []
  return {
    companies: [{ id: 'c1', nombre: 'E', nit: '1', correo: 'a@b.co', tipo: opts.tipo, enabledModules, settings: {} as never, activa: true, createdAt: '' }],
    positions,
    users: [],
  } as unknown as DatabaseSchema
}

function makeUser(role: UserRole, extra: Partial<User> = {}): User {
  return { id: 'u1', companyId: 'c1', nombreCompleto: 'Ana', tipoDocumento: 'CC', numeroDocumento: '1', correo: 'a@a.co', cargo: 'Operario', role, activa: true, createdAt: '', ...extra } as User
}

test('foto: sin overrides la salida es idéntica a la versión anterior (roles × cargo × módulos × tipo)', () => {
  let cases = 0
  for (const tipo of ['empresa', 'academia'] as const) {
    for (const modules of ['default', ['dashboard'], ['dashboard', 'trazabilidad', 'academia', 'turnos-fijos', 'geolocalizacion', 'configuracion', 'informes']] as const) {
      for (const position of ['none', 'perms', 'permsLevels'] as const) {
        for (const role of ROLES) {
          for (const cargo of ['Operario', 'Supervisor de bodega']) {
            for (const positionId of [undefined, 'p1']) {
              const db = makeDb({ tipo, modules: modules as AccessModule[] | 'default', position })
              const user = makeUser(role, { cargo, positionId })
              assert.deepEqual(resolveAllowedModules(db, user), oracleModules(db, user), `modules ${tipo}/${position}/${role}/${cargo}/${positionId}`)
              assert.deepEqual(resolvePermissionLevels(db, user), oracleLevels(db, user), `levels ${tipo}/${position}/${role}/${cargo}/${positionId}`)
              // overrides vacíos o con version solamente: también idéntico
              const empty = makeUser(role, { cargo, positionId, accessOverrides: { version: 1, updatedAt: '', updatedByUserId: 'x' } })
              assert.deepEqual(resolveAllowedModules(db, empty), oracleModules(db, user))
              assert.deepEqual(resolvePermissionLevels(db, empty), oracleLevels(db, user))
              cases++
            }
          }
        }
      }
    }
  }
  assert.ok(cases > 300)
})

const ov = (o: Partial<NonNullable<User['accessOverrides']>>) => ({ version: 1, updatedAt: '', updatedByUserId: 'a', ...o })

test('deny de trazabilidad la quita aunque sea módulo global', () => {
  const db = makeDb({ tipo: 'empresa', modules: ['dashboard', 'turnos-fijos', 'trazabilidad'] })
  const base = makeUser('operativo')
  assert.ok(resolveAllowedModules(db, base).includes('trazabilidad'))
  const u = makeUser('operativo', { accessOverrides: ov({ deny: ['trazabilidad'] }) })
  assert.ok(!resolveAllowedModules(db, u).includes('trazabilidad'))
  assert.ok(!('trazabilidad' in resolvePermissionLevels(db, u)))
  // El cargo con permisos tampoco lo recupera
  const db2 = makeDb({ tipo: 'empresa', modules: ['dashboard', 'geolocalizacion', 'informes', 'trazabilidad'], position: 'perms' })
  const u2 = makeUser('operativo', { positionId: 'p1', accessOverrides: ov({ deny: ['trazabilidad'] }) })
  assert.ok(!resolveAllowedModules(db2, u2).includes('trazabilidad'))
})

test('grant añade módulos de la empresa y se ignora si la empresa no los tiene', () => {
  const db = makeDb({ tipo: 'empresa', modules: ['dashboard', 'turnos-fijos', 'informes'] })
  const u = makeUser('operativo', { accessOverrides: ov({ grant: ['informes', 'facturacion'] }) })
  const mods = resolveAllowedModules(db, u)
  assert.ok(mods.includes('informes'))
  assert.ok(!mods.includes('facturacion'))
  assert.deepEqual(ignoredGrants(u.accessOverrides, ['dashboard', 'turnos-fijos', 'informes']), ['facturacion'])
})

test('levels: none quita el módulo; view/edit/full sustituyen el nivel por defecto', () => {
  const db = makeDb({ tipo: 'empresa', modules: ['dashboard', 'turnos-fijos', 'geolocalizacion', 'academia'] })
  const u = makeUser('supervisor', { accessOverrides: ov({ grant: ['academia'], levels: { 'turnos-fijos': 'none', geolocalizacion: 'view', academia: 'full' } }) })
  const mods = resolveAllowedModules(db, u)
  assert.ok(!mods.includes('turnos-fijos'))
  const lv = resolvePermissionLevels(db, u)
  assert.equal(lv.geolocalizacion, 'view') // el supervisor tendría 'edit'
  assert.equal(lv.academia, 'full')
  assert.equal(lv['turnos-fijos'], undefined)
  // un nivel para un módulo que el usuario no tiene no lo crea
  const u2 = makeUser('operativo', { accessOverrides: ov({ levels: { facturacion: 'full' } }) })
  assert.equal(resolvePermissionLevels(db, u2).facturacion, undefined)
})

test('deny gana sobre grant (si llegara guardado así) y los admin ignoran todo', () => {
  const db = makeDb({ tipo: 'empresa', modules: ['dashboard', 'trazabilidad', 'informes'] })
  const u = makeUser('operativo', { accessOverrides: ov({ grant: ['informes'], deny: ['informes'] }) })
  assert.ok(!resolveAllowedModules(db, u).includes('informes'))
  const admin = makeUser('admin', { accessOverrides: ov({ deny: ['trazabilidad', 'dashboard'], levels: { informes: 'view' } }) })
  assert.deepEqual(resolveAllowedModules(db, admin), oracleModules(db, makeUser('admin')))
  assert.deepEqual(resolvePermissionLevels(db, admin), oracleLevels(db, makeUser('admin')))
  assert.equal(hasOverrides(admin), false)
  assert.deepEqual(productAccess(admin, 'trazabilidad'), { enforced: false })
})

test('resolveBaseAllowedModules ignora los overrides', () => {
  const db = makeDb({ tipo: 'empresa', modules: ['dashboard', 'trazabilidad'] })
  const u = makeUser('operativo', { accessOverrides: ov({ deny: ['trazabilidad'] }) })
  assert.ok(resolveBaseAllowedModules(db, u).includes('trazabilidad'))
})

test('applyOverridesToModules / Levels son puras y no mutan la base', () => {
  const base: AccessModule[] = ['dashboard']
  const out = applyOverridesToModules(base, ov({ grant: ['informes'] }), ['dashboard', 'informes'])
  assert.deepEqual(base, ['dashboard'])
  assert.deepEqual(out, ['dashboard', 'informes'])
  const lv = { dashboard: 'view' as PermissionLevel }
  const out2 = applyOverridesToLevels(lv, ov({ levels: { dashboard: 'edit' } }), ['dashboard'])
  assert.equal(lv.dashboard, 'view')
  assert.equal(out2.dashboard, 'edit')
})

test('productAccess: no exigido, denegado y permitido con nivel', () => {
  const none = makeUser('operativo')
  assert.deepEqual(productAccess(none, 'trazabilidad'), { enforced: false })
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ grant: ['academia'] }) }), 'academia'), { enforced: false })
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ deny: ['trazabilidad'] }) }), 'trazabilidad'), { enforced: true, allowed: false })
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ levels: { academia: 'none' } }) }), 'academia'), { enforced: true, allowed: false })
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ levels: { academia: 'view' } }) }), 'academia'), { enforced: true, allowed: true, level: 'view' })
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ levels: { trazabilidad: 'full' } }) }), 'trazabilidad'), { enforced: true, allowed: true, level: 'full' })
  // deny de otro módulo no afecta
  assert.deepEqual(productAccess(makeUser('operativo', { accessOverrides: ov({ deny: ['informes'] }) }), 'trazabilidad'), { enforced: false })
})

test('validateOverrides: válido, módulo/nivel inválido, conflicto, límites y vacío', () => {
  const ok = validateOverrides({ grant: ['academia', 'academia'], deny: ['trazabilidad'], levels: { academia: 'view' } })
  assert.equal(ok.ok, true)
  if (ok.ok) { assert.deepEqual(ok.grant, ['academia']); assert.equal(ok.isEmpty, false) }
  const empty = validateOverrides({})
  assert.equal(empty.ok && empty.isEmpty, true)
  assert.equal((validateOverrides(null) as { ok: boolean }).ok, true)
  const badMod = validateOverrides({ grant: ['nada'] })
  assert.deepEqual(badMod.ok === false && badMod.code, 'INVALID_MODULE')
  const badLevelMod = validateOverrides({ levels: { nada: 'view' } })
  assert.deepEqual(badLevelMod.ok === false && badLevelMod.code, 'INVALID_MODULE')
  const badLevel = validateOverrides({ levels: { academia: 'admin' } })
  assert.deepEqual(badLevel.ok === false && badLevel.code, 'INVALID_LEVEL')
  const conflict = validateOverrides({ grant: ['academia'], deny: ['academia'] })
  assert.deepEqual(conflict.ok === false && conflict.code, 'GRANT_DENY_CONFLICT')
  const many = validateOverrides({ grant: Array.from({ length: 41 }, () => 'academia') })
  assert.equal(many.ok, false)
  assert.equal(validateOverrides({ grant: 'academia' }).ok, false)
  assert.equal(validateOverrides({ levels: [] }).ok, false)
  void defaultPermissionsByRole
})
