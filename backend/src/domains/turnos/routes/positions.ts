/**
 * Cargos de la empresa.
 *
 *  GET   /positions                   lista los cargos de la empresa
 *  GET   /positions/modules-catalog   módulos asignables a un cargo (admin o crear-cargos) — ADR 0014
 *  GET   /positions/tracer-features-catalog  funciones de Tracer que el root permitió (ADR 0015)
 *  POST  /positions                   crea un cargo (admin)
 *  PATCH /positions/:positionId       edita un cargo (admin)
 *
 * `accessExplicit: true` hace que los permisos del cargo se cumplan también en Tracer y Horarios.
 * La empresa sale SIEMPRE del usuario autenticado. El almacén es inyectable para las pruebas.
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import type { AccessModule, Company, ConfigAuditDoc, Position, User } from '../types.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { createPosition, updatePosition } from '../lib/database.js'
import { assignableCatalog, positionAuditChanges, validatePositionAccess } from '../lib/position-access.js'
import { insertConfigAudit, recordConfigAudit } from '../lib/config-audit.js'
import { invalidateAllKlockAccess } from '../lib/klock-access.js'
import { readAllowed, type FeatureKey } from '../../trazabilidad/lib/features.js'
import { tracerFeatureCatalog, validateTracerFeatures } from '../../trazabilidad/lib/tracer-feature-catalog.js'

export type PositionsStore = {
  /** Usuario autenticado (empresa, cargo y nombre). */
  getUser(userId: string): Promise<Pick<User, 'id' | 'companyId' | 'positionId' | 'nombreCompleto'> | null>
  getCompany(companyId: string): Promise<Pick<Company, 'id' | 'tipo' | 'enabledModules'> | null>
  getPosition(companyId: string, positionId: string): Promise<Position | null>
  listPositions(companyId: string): Promise<Position[]>
  create(position: Omit<Position, 'id'>): Promise<Position>
  update(position: Position): Promise<Position>
  insertAudit(doc: ConfigAuditDoc): Promise<void>
  /** Funciones de Tracer permitidas por el root (company_settings.allowedFeatures). Opcional: sin él, valores por defecto. */
  getTracerAllowed?(companyId: string): Promise<Record<FeatureKey, boolean>>
}

export const mongoPositionsStore: PositionsStore = {
  async getUser(userId) {
    const { getUsersCollection } = await import('../lib/mongodb.js')
    return (await (await getUsersCollection()).findOne({ id: userId } as never, { projection: { _id: 0, id: 1, companyId: 1, positionId: 1, nombreCompleto: 1 } })) as never
  },
  async getCompany(companyId) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    return (await (await getCompaniesCollection()).findOne({ id: companyId } as never, { projection: { _id: 0, id: 1, tipo: 1, enabledModules: 1 } })) as never
  },
  async getPosition(companyId, positionId) {
    const { getPositionsCollection } = await import('../lib/mongodb.js')
    return (await (await getPositionsCollection()).findOne({ id: positionId, companyId } as never, { projection: { _id: 0 } })) as Position | null
  },
  async listPositions(companyId) {
    const { getPositionsCollection } = await import('../lib/mongodb.js')
    return (await (await getPositionsCollection()).find({ companyId } as never).project({ _id: 0 }).toArray()) as unknown as Position[]
  },
  create: createPosition,
  update: updatePosition,
  insertAudit: insertConfigAudit,
  async getTracerAllowed(companyId) {
    const { mongoFeaturesStore } = await import('../../trazabilidad/lib/features-update.js')
    return readAllowed(await mongoFeaturesStore.find(companyId))
  },
}

const err = (response: Response, status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
  response.status(status).json({ code, message, details })

export function createPositionsRouter(store: PositionsStore = mongoPositionsStore) {
  const router = Router()
  router.use(requireAuth)

  type Ctx = { userId: string; companyId: string; actorName?: string; tipo: Company['tipo']; enabledModules: AccessModule[] | undefined }

  async function loadCtx(request: Request): Promise<Ctx | null> {
    const auth = request.authUser!
    const user = await store.getUser(auth.userId)
    const companyId = auth.companyId || user?.companyId || ''
    if (!companyId) return null
    const company = await store.getCompany(companyId)
    return {
      userId: auth.userId, companyId, actorName: user?.nombreCompleto,
      tipo: company?.tipo ?? 'empresa',
      enabledModules: company?.enabledModules,
    }
  }

  const audit = (ctx: Ctx, changes: ConfigAuditDoc['changes']) =>
    recordConfigAudit(store, { companyId: ctx.companyId, area: 'positions', actorUserId: ctx.userId, actorName: ctx.actorName, changes })

  router.get('/', async (request, response, next) => {
    try {
      const ctx = await loadCtx(request)
      response.json(ctx ? await store.listPositions(ctx.companyId) : [])
    } catch (e) { next(e) }
  })

  /** Admin, o quien tenga `crear-cargos` en su cargo / permisos efectivos. */
  async function requireAdminOrCrearCargos(request: Request, response: Response, next: NextFunction) {
    try {
      const auth = request.authUser!
      if (auth.role === 'admin' || auth.role === 'root') { next(); return }
      const user = await store.getUser(auth.userId)
      const companyId = auth.companyId || user?.companyId || ''
      const position = user?.positionId ? await store.getPosition(companyId, user.positionId) : null
      if (position?.permissions?.includes('crear-cargos')) { next(); return }
      err(response, 403, 'FORBIDDEN', 'No tienes permisos para esta acción.')
    } catch (e) { next(e) }
  }

  /** Funciones de Tracer asignables al cargo: solo las que el root permitió y si la empresa tiene el módulo. */
  async function tracerCatalog(ctx: Ctx) {
    const hasModule = assignableCatalog(ctx.tipo, ctx.enabledModules).some((e) => e.module === 'trazabilidad')
    if (!hasModule) return { available: false, features: [] }
    const allowed = await allowedOf(ctx.companyId)
    return { available: true, features: tracerFeatureCatalog(allowed) }
  }
  const allowedOf = async (companyId: string) => store.getTracerAllowed ? store.getTracerAllowed(companyId) : readAllowed(null)

  router.get('/tracer-features-catalog', requireAdminOrCrearCargos, async (request, response, next) => {
    try {
      const ctx = await loadCtx(request)
      if (!ctx) { err(response, 400, 'NO_COMPANY', 'No fue posible identificar la empresa del usuario autenticado.'); return }
      response.setHeader('Cache-Control', 'no-store')
      response.json(await tracerCatalog(ctx))
    } catch (e) { next(e) }
  })

  router.get('/modules-catalog', requireAdminOrCrearCargos, async (request, response, next) => {
    try {
      const ctx = await loadCtx(request)
      if (!ctx) { err(response, 400, 'NO_COMPANY', 'No fue posible identificar la empresa del usuario autenticado.'); return }
      const modules = assignableCatalog(ctx.tipo, ctx.enabledModules).map(({ types: _t, ...rest }) => rest)
      response.setHeader('Cache-Control', 'no-store')
      const tracer = await tracerCatalog(ctx).catch(() => ({ available: false, features: [] }))
      response.json({ tipo: ctx.tipo, levels: ['view', 'edit', 'full'], modules, tracerFeatures: tracer.features })
    } catch (e) { next(e) }
  })

  router.post('/', requireRole(['admin']), async (request, response, next) => {
    try {
      const { nombre, descripcion, permissions, permissionLevels, valorHora, accessExplicit, tracerFeatures, klockAccess } = request.body ?? {}
      if (!nombre) { response.status(400).json({ message: 'El nombre del cargo es requerido.' }); return }

      const ctx = await loadCtx(request)
      if (!ctx) { response.status(400).json({ message: 'No fue posible identificar la compania asociada al usuario autenticado.' }); return }

      const v = validatePositionAccess({ permissions, permissionLevels, accessExplicit }, { tipo: ctx.tipo, enabledModules: ctx.enabledModules })
      if (!v.ok) { err(response, v.status, v.code, v.message, v.details); return }
      if (v.accessExplicit && !v.permissions) {
        err(response, 400, 'PERMISSIONS_REQUIRED', 'Selecciona al menos un módulo para el cargo.', { field: 'permissions' }); return
      }

      let tracerMap: Record<string, boolean> | undefined
      if (tracerFeatures !== undefined && tracerFeatures !== null) {
        const tv = validateTracerFeatures(tracerFeatures, await allowedOf(ctx.companyId))
        if (!tv.ok) { err(response, tv.status, tv.code, tv.message, tv.details); return }
        tracerMap = tv.value ?? undefined
      }

      const explicit = v.accessExplicit === true
      const now = new Date().toISOString()
      const createPermissions = explicit
        ? v.permissions!
        : Array.isArray(permissions) ? permissions.filter((i): i is AccessModule => typeof i === 'string') : ['dashboard', 'turnos-fijos']
      // Sin el módulo trazabilidad las funciones de Tracer no tienen sentido: se ignoran.
      if (tracerMap && !createPermissions.includes('trazabilidad')) tracerMap = undefined
      const position = await store.create({
        companyId: ctx.companyId,
        nombre,
        descripcion,
        permissions: explicit
          ? v.permissions!
          : Array.isArray(permissions) ? permissions.filter((i): i is AccessModule => typeof i === 'string') : ['dashboard', 'turnos-fijos'],
        permissionLevels: explicit ? v.permissionLevels
          : permissionLevels && typeof permissionLevels === 'object' ? permissionLevels : undefined,
        valorHora: typeof valorHora === 'number' ? valorHora : undefined,
        activa: true,
        createdAt: now,
        ...(tracerMap && Object.keys(tracerMap).length ? { tracerFeatures: tracerMap } : {}),
        ...(klockAccess === false ? { klockAccess: false } : {}),
        ...(explicit ? { accessExplicit: true, accessUpdatedAt: now, accessUpdatedBy: ctx.userId } : {}),
      })
      await audit(ctx, positionAuditChanges(null, position))
      if (explicit || position.tracerFeatures) invalidateAllKlockAccess()
      response.status(201).json(position)
    } catch (e) { next(e) }
  })

  router.patch('/:positionId', requireRole(['admin']), async (request, response, next) => {
    try {
      const ctx = await loadCtx(request)
      if (!ctx) { response.status(404).json({ message: 'El cargo no existe para la compania autenticada.' }); return }
      const position = await store.getPosition(ctx.companyId, String(request.params.positionId))
      if (!position) { response.status(404).json({ message: 'El cargo no existe para la compania autenticada.' }); return }

      const { nombre, descripcion, permissions, permissionLevels, valorHora, accessExplicit, tracerFeatures, klockAccess } = request.body ?? {}
      const v = validatePositionAccess(
        { permissions, permissionLevels, accessExplicit },
        { tipo: ctx.tipo, enabledModules: ctx.enabledModules, currentExplicit: position.accessExplicit === true },
      )
      if (!v.ok) { err(response, v.status, v.code, v.message, v.details); return }

      const explicit = v.accessExplicit === true
      const nextPermissions = explicit && v.permissions ? v.permissions
        : Array.isArray(permissions) ? permissions.filter((i): i is AccessModule => typeof i === 'string') : position.permissions
      // Al pasar a explícito sin enviar permisos, se parte de lo que el cargo ya tenía.
      if (explicit && !v.permissions && accessExplicit === true && !position.accessExplicit) {
        const recheck = validatePositionAccess({ permissions: position.permissions, permissionLevels: v.permissionLevels ?? position.permissionLevels, accessExplicit: true }, { tipo: ctx.tipo, enabledModules: ctx.enabledModules })
        if (!recheck.ok) { err(response, recheck.status, recheck.code, recheck.message, recheck.details); return }
      }
      const nextLevels = explicit && v.permissionLevels ? v.permissionLevels
        : permissionLevels && typeof permissionLevels === 'object' ? permissionLevels : position.permissionLevels

      const next: Position = {
        ...position,
        nombre: typeof nombre === 'string' && nombre ? nombre : position.nombre,
        descripcion: descripcion === undefined ? position.descripcion
          : typeof descripcion === 'string' ? descripcion : position.descripcion,
        permissions: nextPermissions.length ? nextPermissions : position.permissions,
        permissionLevels: nextLevels,
        valorHora: typeof valorHora === 'number' ? valorHora : position.valorHora,
      }
      if (typeof accessExplicit === 'boolean') next.accessExplicit = accessExplicit
      // Acceso a Klock (true = sí; false = solo Horarios por fuera de Klock).
      if (typeof klockAccess === 'boolean') next.klockAccess = klockAccess
      // Funciones de Tracer (ADR 0015): undefined = sin cambios; null o {} = quitar; sin módulo trazabilidad se limpian.
      if (tracerFeatures !== undefined) {
        const tv = validateTracerFeatures(tracerFeatures, await allowedOf(ctx.companyId))
        if (!tv.ok) { err(response, tv.status, tv.code, tv.message, tv.details); return }
        if (tv.value && Object.keys(tv.value).length) next.tracerFeatures = tv.value as Record<string, boolean>
        else delete next.tracerFeatures
      }
      if (next.tracerFeatures && !next.permissions.includes('trazabilidad')) delete next.tracerFeatures
      const tracerChanged = JSON.stringify(position.tracerFeatures ?? null) !== JSON.stringify(next.tracerFeatures ?? null)
      const changes = positionAuditChanges(position, next)
      const accessChanged = changes.length > 0
      if (accessChanged) {
        next.accessUpdatedAt = new Date().toISOString()
        next.accessUpdatedBy = ctx.userId
      }

      // El cliente de Mongo guarda null cuando un campo es undefined: se deja explícito para que $set lo borre.
      const updated = await store.update(next.tracerFeatures || !position.tracerFeatures ? next : { ...next, tracerFeatures: null as never })
      if (accessChanged) await audit(ctx, changes)
      if (accessChanged || tracerChanged) invalidateAllKlockAccess()
      response.json(updated)
    } catch (e) { next(e) }
  })

  return router
}

export const positionsRouter = createPositionsRouter()
