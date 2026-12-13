/**
 * Permisos por usuario (solo admin) — ADR 0006.
 *
 *  GET /users/:userId/access        → vista (base, overrides, efectivos, productos)
 *  PUT /users/:userId/access        → reemplaza los overrides (vacío = vuelve al cargo)
 *  GET /users/:userId/access/audit  → historial (P2)
 *
 * Se monta dentro de usersRouter (que ya exige requireAuth). La empresa sale
 * SIEMPRE del token/usuario del actor; el cuerpo nunca la define. El almacén es
 * inyectable para poder probar las rutas sin Mongo.
 */
import { Router, type Request, type Response } from 'express'
import { randomUUID } from 'node:crypto'
import type { AccessAuditDoc, AccessOverrides, Company, Position, User } from '../types.js'
import { checkAccessEdit } from '../lib/user-admin.js'
import { validateOverrides } from '../lib/access-overrides.js'
import { buildUserAccessView } from '../lib/user-access-view.js'
import { invalidateAccess } from '../lib/access-cache.js'
import { invalidateKlockAccess } from '../lib/klock-access.js'

export type UserAccessStore = {
  getUser(userId: string): Promise<User | null>
  getCompany(companyId: string): Promise<Company | null>
  getPosition(positionId: string): Promise<Position | null>
  /** Escritura condicional por versión (0 = sin overrides). Devuelve false si otro admin cambió antes. */
  casOverrides(userId: string, companyId: string, expectedVersion: number, next: AccessOverrides | null): Promise<boolean>
  insertAudit(doc: AccessAuditDoc): Promise<void>
  listAudit(companyId: string, targetUserId: string, limit: number): Promise<AccessAuditDoc[]>
}

export const mongoUserAccessStore: UserAccessStore = {
  async getUser(userId) {
    const { getUsersCollection } = await import('../lib/mongodb.js')
    return (await (await getUsersCollection()).findOne({ id: userId } as never, { projection: { _id: 0, passwordHash: 0, faceDescriptor: 0, faceProfile: 0, biometric: 0 } })) as User | null
  },
  async getCompany(companyId) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    return (await (await getCompaniesCollection()).findOne({ id: companyId } as never, { projection: { _id: 0 } })) as Company | null
  },
  async getPosition(positionId) {
    const { getPositionsCollection } = await import('../lib/mongodb.js')
    return (await (await getPositionsCollection()).findOne({ id: positionId } as never, { projection: { _id: 0 } })) as Position | null
  },
  async casOverrides(userId, companyId, expectedVersion, next) {
    const { getUsersCollection } = await import('../lib/mongodb.js')
    const col = await getUsersCollection()
    const filter: Record<string, unknown> = { id: userId, companyId }
    if (expectedVersion === 0) filter.accessOverrides = null // ausente o null (el cliente guarda null por undefined)
    else filter['accessOverrides.version'] = expectedVersion
    // Solo se toca accessOverrides: no se reescribe el usuario completo.
    const update = next ? { $set: { accessOverrides: next } } : { $unset: { accessOverrides: '' } }
    const res = await col.updateOne(filter as never, update as never)
    return res.matchedCount === 1
  },
  async insertAudit(doc) {
    const { getAccessAuditCollection } = await import('../lib/mongodb.js')
    await (await getAccessAuditCollection()).insertOne({ ...doc } as never)
  },
  async listAudit(companyId, targetUserId, limit) {
    const { getAccessAuditCollection } = await import('../lib/mongodb.js')
    return (await (await getAccessAuditCollection()).find({ companyId, targetUserId } as never).project({ _id: 0 }).sort({ at: -1 }).limit(limit).toArray()) as unknown as AccessAuditDoc[]
  },
}

const NOT_FOUND = { code: 'NOT_FOUND', message: 'Usuario no encontrado.' }

export function createUserAccessRouter(store: UserAccessStore = mongoUserAccessStore): Router {
  const router = Router({ mergeParams: true })

  /** Actor y objetivo de la misma empresa; responde y devuelve null si algo falla. */
  async function loadActorAndTarget(req: Request, res: Response): Promise<{ actor: User; target: User } | null> {
    const auth = req.authUser
    if (!auth || auth.role !== 'admin') {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Solo un administrador puede cambiar permisos.' })
      return null
    }
    const actor = await store.getUser(auth.userId)
    if (!actor || actor.role !== 'admin' || actor.activa === false) {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Solo un administrador puede cambiar permisos.' })
      return null
    }
    const target = await store.getUser(String(req.params.userId))
    // Nunca se confía en un id del cliente: debe ser de la empresa del actor.
    if (!target || target.companyId !== actor.companyId) {
      res.status(404).json(NOT_FOUND)
      return null
    }
    return { actor, target }
  }

  async function viewOf(actor: User, target: User) {
    const [company, position] = await Promise.all([
      store.getCompany(target.companyId),
      target.positionId ? store.getPosition(target.positionId) : Promise.resolve(null),
    ])
    return buildUserAccessView({ user: target, company, position: position && position.companyId === target.companyId ? position : null, actor })
  }

  router.get('/', async (req, res) => {
    const pair = await loadActorAndTarget(req, res)
    if (!pair) return
    res.setHeader('Cache-Control', 'no-store')
    res.json(await viewOf(pair.actor, pair.target))
  })

  router.put('/', async (req, res) => {
    const pair = await loadActorAndTarget(req, res)
    if (!pair) return
    const { actor, target } = pair
    const check = checkAccessEdit({ actor, target })
    if (!check.ok) { res.status(check.status).json({ code: check.code, message: check.message }); return }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const valid = validateOverrides(body)
    if (!valid.ok) { res.status(valid.status).json({ code: valid.code, message: valid.message }); return }

    const currentVersion = target.accessOverrides?.version ?? 0
    const expected = body.expectedVersion
    if (expected !== undefined && expected !== null) {
      if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
        res.status(400).json({ code: 'INVALID_BODY', message: '"expectedVersion" debe ser un entero mayor o igual a 0.' })
        return
      }
      if (expected !== currentVersion) {
        res.status(409).json({ code: 'VERSION_CONFLICT', message: 'Otro administrador cambió estos permisos. Recarga e inténtalo de nuevo.' })
        return
      }
    }

    const before = target.accessOverrides ?? null
    const now = new Date().toISOString()
    let next: AccessOverrides | null = null
    if (!valid.isEmpty) {
      next = {
        ...(valid.grant.length ? { grant: valid.grant } : {}),
        ...(valid.deny.length ? { deny: valid.deny } : {}),
        ...(Object.keys(valid.levels).length ? { levels: valid.levels } : {}),
        version: currentVersion + 1,
        updatedAt: now,
        updatedByUserId: actor.id,
      }
    }
    // Vaciar algo que ya está vacío no escribe ni audita.
    if (!next && !before) { res.json(await viewOf(actor, target)); return }

    const written = await store.casOverrides(target.id, target.companyId, currentVersion, next)
    if (!written) {
      res.status(409).json({ code: 'VERSION_CONFLICT', message: 'Otro administrador cambió estos permisos. Recarga e inténtalo de nuevo.' })
      return
    }
    target.accessOverrides = next ?? undefined
    if (!next) delete target.accessOverrides

    try {
      await store.insertAudit({
        id: `audit-${randomUUID()}`,
        companyId: target.companyId,
        action: next ? 'access.update' : 'access.clear',
        actorUserId: actor.id,
        actorName: actor.nombreCompleto,
        targetUserId: target.id,
        targetName: target.nombreCompleto,
        before,
        after: next,
        at: now,
      })
    } catch (error) {
      // El cambio ya está aplicado: no se revierte, pero queda constancia en el log.
      console.error('[access] No se pudo escribir la auditoría de permisos:', error instanceof Error ? error.message : 'error')
    }
    invalidateAccess({ userId: target.id })
    invalidateKlockAccess(target.id)
    res.json(await viewOf(actor, target))
  })

  router.get('/audit', async (req, res) => {
    const pair = await loadActorAndTarget(req, res)
    if (!pair) return
    const raw = Number(req.query.limit ?? 20)
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 100) : 20
    res.json({ items: await store.listAudit(pair.target.companyId, pair.target.id, limit) })
  })

  return router
}
