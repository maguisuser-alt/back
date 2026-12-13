/** Permisos por cargo (ADR 0014): validación, catálogo, auditoría y enforcement puro. */
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSchema, Position, User } from '../types.js'
import { assignableCatalog, baseModulesFor, controlledModulesFor, effectiveEnabledModules, positionAuditChanges, validatePositionAccess } from './position-access.ts'
import { productAccess } from './access-overrides.ts'
import { getDefaultModulesByType, resolveAllowedModules, resolvePermissionLevels } from './access.ts'
import { __setKlockUserLoaderForTests, getKlockProductAccess, invalidateAllKlockAccess } from './klock-access.ts'

const EN = ['dashboard', 'turnos-fijos', 'informes', 'trazabilidad', 'academia', 'whatsapp-turnos', 'configuracion'] as never

test('catálogo: filtra por enabledModules y tipo, sin campo interno', () => {
  const cat = assignableCatalog('empresa', EN)
  const mods = cat.map((e) => e.module)
  // Controlados por interruptor: solo los encendidos. Base: siempre.
  for (const m of ['academia', 'informes', 'trazabilidad', 'turnos-fijos', 'whatsapp-turnos']) assert.ok(mods.includes(m as never), m)
  for (const m of ['facturacion', 'geolocalizacion', 'biometria-facial', 'turnos-rotativos', 'horas-extras-recargos']) assert.ok(!mods.includes(m as never), m)
  for (const m of ['dashboard', 'configuracion', 'permisos-ausencias', 'teletrabajo', 'crear-cargos']) assert.ok(mods.includes(m as never), m)
  assert.ok(!assignableCatalog('academia', ['turnos-fijos', 'dashboard'] as never).some((e) => e.module === 'turnos-fijos'))
  assert.ok(assignableCatalog('empresa', undefined).length > 0)
})

test('validación: cargo sin accessExplicit conserva el comportamiento histórico (acepta lo que antes)', () => {
  const r = validatePositionAccess({ permissions: ['modulo-raro'], permissionLevels: { x: 'zzz' } }, { tipo: 'empresa', enabledModules: EN })
  assert.deepEqual(r, { ok: true })
})

test('validación explícita: módulo desconocido, no habilitado, nivel inválido, vacío, tipos erróneos', () => {
  const ctx = { tipo: 'empresa' as const, enabledModules: EN }
  const e = (input: object) => validatePositionAccess({ accessExplicit: true, ...input }, ctx) as { ok: false; code: string; details: unknown }
  assert.equal(e({ permissions: ['nada'] }).code, 'INVALID_MODULE')
  assert.equal(e({ permissions: ['facturacion'] }).code, 'MODULE_NOT_ENABLED')
  assert.deepEqual((e({ permissions: ['facturacion'] }).details as { modules: string[] }).modules, ['facturacion'])
  assert.equal(e({ permissions: ['dashboard'], permissionLevels: { dashboard: 'none' } }).code, 'INVALID_LEVEL')
  assert.equal(e({ permissions: ['dashboard'], permissionLevels: { facturacion: 'view' } }).code, 'MODULE_NOT_ENABLED')
  assert.equal(e({ permissions: [] }).code, 'PERMISSIONS_REQUIRED')
  assert.equal(e({ permissions: 'dashboard' }).code, 'INVALID_BODY')
  assert.equal(validatePositionAccess({ accessExplicit: 'si' }, ctx).ok, false)
})

test('validación explícita: caso feliz, quita repetidos y descarta niveles de módulos que el cargo no incluye', () => {
  const r = validatePositionAccess(
    { accessExplicit: true, permissions: ['dashboard', 'trazabilidad', 'dashboard'], permissionLevels: { trazabilidad: 'view', informes: 'edit' } },
    { tipo: 'empresa', enabledModules: EN },
  )
  assert.deepEqual(r, { ok: true, accessExplicit: true, permissions: ['dashboard', 'trazabilidad'], permissionLevels: { trazabilidad: 'view' } })
})

test('validación: cargo ya explícito valida aunque el PATCH no envíe accessExplicit', () => {
  const r = validatePositionAccess({ permissions: ['facturacion'] }, { tipo: 'empresa', enabledModules: EN, currentExplicit: true })
  assert.equal(r.ok, false)
})

test('auditoría: solo claves que cambiaron, orden de permisos irrelevante', () => {
  const before = { id: 'p1', permissions: ['a', 'b'], permissionLevels: { a: 'view' } } as unknown as Position
  const same = { ...before, nombre: 'X', permissions: ['b', 'a'] } as Position
  assert.deepEqual(positionAuditChanges(before, same), [])
  const after = { ...same, permissions: ['a'], accessExplicit: true } as Position
  const keys = positionAuditChanges(before, after).map((c) => c.key)
  assert.deepEqual(keys, ['p1 (X).permissions', 'p1 (X).accessExplicit'])
  assert.equal(positionAuditChanges(null, after).length, 3)
})

// ── Enforcement ────────────────────────────────────────────────────────────
const pa = (permissions: string[], permissionLevels: Record<string, string> = {}) => ({ permissions: permissions as never, permissionLevels: permissionLevels as never })

test('productAccess: sin positionAccess ni overrides no se exige (igual que hoy)', () => {
  assert.deepEqual(productAccess({ role: 'operativo' }, 'trazabilidad'), { enforced: false })
})
test('productAccess: cargo explícito sin trazabilidad → denegado; con view → view; sin nivel → edit', () => {
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['dashboard']) }, 'trazabilidad'), { enforced: true, allowed: false })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['trazabilidad'], { trazabilidad: 'view' }) }, 'trazabilidad'), { enforced: true, allowed: true, level: 'view' })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['academia']) }, 'academia'), { enforced: true, allowed: true, level: 'edit' })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['academia'], { academia: 'full' }) }, 'academia'), { enforced: true, allowed: true, level: 'full' })
})
test('productAccess: el override del usuario gana al cargo; el admin no se exige', () => {
  const ov = (o: object) => ({ version: 1, updatedAt: '', updatedByUserId: 'a', ...o }) as never
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['trazabilidad']), accessOverrides: ov({ deny: ['trazabilidad'] }) }, 'trazabilidad'), { enforced: true, allowed: false })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa([]), accessOverrides: ov({ levels: { trazabilidad: 'full' } }) }, 'trazabilidad'), { enforced: true, allowed: true, level: 'full' })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['trazabilidad'], { trazabilidad: 'view' }), accessOverrides: ov({ levels: { trazabilidad: 'edit' } }) }, 'trazabilidad'), { enforced: true, allowed: true, level: 'edit' })
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['dashboard']), accessOverrides: ov({ grant: ['trazabilidad'] }) }, 'trazabilidad'), { enforced: true, allowed: true, level: 'edit' })
  // override de OTRO módulo no anula el cargo para este
  assert.deepEqual(productAccess({ role: 'operativo', positionAccess: pa(['dashboard']), accessOverrides: ov({ deny: ['informes'] }) }, 'trazabilidad'), { enforced: true, allowed: false })
  assert.deepEqual(productAccess({ role: 'admin', positionAccess: pa([]) }, 'trazabilidad'), { enforced: false })
})

// ── resolveAllowedModules / resolvePermissionLevels ────────────────────────
const mkDb = (position: Partial<Position>): DatabaseSchema => ({
  companies: [{ id: 'c1', tipo: 'empresa', enabledModules: EN }],
  positions: [{ id: 'p1', companyId: 'c1', nombre: 'P', permissions: ['dashboard', 'turnos-fijos'], activa: true, createdAt: '', ...position }],
  users: [],
} as unknown as DatabaseSchema)
const user = (extra: Partial<User> = {}) => ({ id: 'u', companyId: 'c1', role: 'operativo', positionId: 'p1', ...extra }) as User

test('resolve: cargo sin accessExplicit = igual que hoy (trazabilidad global se agrega)', () => {
  const db = mkDb({})
  assert.deepEqual(resolveAllowedModules(db, user()), ['dashboard', 'turnos-fijos', 'trazabilidad'])
  assert.equal(resolvePermissionLevels(db, user()).trazabilidad, 'view')
})
test('resolve: cargo explícito sin trazabilidad la excluye; con nivel view la deja en view; sin nivel edit', () => {
  const db = mkDb({ accessExplicit: true })
  assert.deepEqual(resolveAllowedModules(db, user()), ['dashboard', 'turnos-fijos'])
  const db2 = mkDb({ accessExplicit: true, permissions: ['dashboard', 'trazabilidad', 'academia'], permissionLevels: { trazabilidad: 'view' } })
  assert.deepEqual(resolveAllowedModules(db2, user()), ['dashboard', 'trazabilidad', 'academia'])
  const lv = resolvePermissionLevels(db2, user())
  assert.equal(lv.trazabilidad, 'view'); assert.equal(lv.academia, 'edit')
})
test('resolve: override de usuario gana sobre cargo explícito; admin intacto', () => {
  const db = mkDb({ accessExplicit: true, permissions: ['dashboard', 'trazabilidad'], permissionLevels: { trazabilidad: 'view' } })
  const u = user({ accessOverrides: { deny: ['trazabilidad'], version: 1, updatedAt: '', updatedByUserId: 'a' } })
  assert.ok(!resolveAllowedModules(db, u).includes('trazabilidad'))
  const u2 = user({ accessOverrides: { levels: { trazabilidad: 'full' }, version: 1, updatedAt: '', updatedByUserId: 'a' } })
  assert.equal(resolvePermissionLevels(db, u2).trazabilidad, 'full')
  assert.ok(resolveAllowedModules(db, user({ role: 'admin' })).includes('trazabilidad'))
})

// ── getKlockProductAccess con cargo explícito + caché ──────────────────────
let calls = 0
let store: Record<string, unknown>
beforeEach(() => { calls = 0; store = { u1: { role: 'operativo', positionAccess: pa(['dashboard']) } }; delete process.env.KLOCK_ACCESS_ENFORCEMENT; __setKlockUserLoaderForTests(async (id) => { calls++; return (store[id] as never) ?? null }) })
afterEach(() => { __setKlockUserLoaderForTests(null); delete process.env.KLOCK_ACCESS_ENFORCEMENT })

test('getKlockProductAccess: cargo explícito deniega, caché de 15 s, invalidateAll fuerza relectura', async () => {
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: true, allowed: false })
  store.u1 = { role: 'operativo', positionAccess: pa(['trazabilidad'], { trazabilidad: 'view' }) }
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: true, allowed: false }) // caché
  invalidateAllKlockAccess()
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: true, allowed: true, level: 'view' })
  assert.equal(calls, 2)
})
test('getKlockProductAccess: kill switch apaga también el cargo explícito', async () => {
  process.env.KLOCK_ACCESS_ENFORCEMENT = 'false'
  assert.deepEqual(await getKlockProductAccess('u1', 'trazabilidad'), { enforced: false })
})

test('catálogo: un módulo controlado apagado en el panel no sale aunque sea de la empresa por defecto; base siempre sale', () => {
  const sinNada = assignableCatalog('empresa', [] as never).map((e) => e.module)
  assert.ok(!sinNada.includes('turnos-fijos') && !sinNada.includes('trazabilidad'))
  assert.ok(sinNada.includes('dashboard') && sinNada.includes('configuracion'))
  // academia (módulo controlado) no existe en el tipo empresa si no se enciende; en academia sí cuando está encendido.
  assert.ok(assignableCatalog('academia', ['academia'] as never).some((e) => e.module === 'academia'))
  assert.deepEqual(effectiveEnabledModules('empresa', undefined), getDefaultModulesByType('empresa'))
  assert.deepEqual(effectiveEnabledModules('empresa', ['informes'] as never), ['informes'])
  assert.ok(!baseModulesFor('empresa').includes('informes' as never))
  assert.ok(controlledModulesFor('empresa').every((m) => m !== 'academia'))
})

test('módulos base: cargo explícito los recibe aunque enabledModules no los incluya; cargo legacy igual que antes', () => {
  const db = (explicit: boolean) => ({
    companies: [{ id: 'c', tipo: 'empresa', enabledModules: ['trazabilidad', 'informes'] }],
    positions: [{ id: 'p', companyId: 'c', nombre: 'x', permissions: ['configuracion', 'informes', 'facturacion'], ...(explicit ? { accessExplicit: true } : {}) }],
    users: [],
  }) as unknown as DatabaseSchema
  const user = { id: 'u', companyId: 'c', role: 'operativo', positionId: 'p' } as unknown as User
  const explicit = resolveAllowedModules(db(true), user)
  assert.ok(explicit.includes('configuracion') && explicit.includes('informes'))
  assert.ok(!explicit.includes('facturacion')) // controlado y apagado: sigue fuera
  const legacy = resolveAllowedModules(db(false), user)
  assert.ok(!legacy.includes('configuracion')) // igual que hoy
  assert.ok(legacy.includes('informes') && legacy.includes('trazabilidad'))
})
