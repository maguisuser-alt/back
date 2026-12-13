import { Router } from 'express'
import { resolveAllowedModules, resolveCompanyIdForUser } from '../lib/access.js'
import { readDatabase } from '../lib/database.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { publicUser } from '../lib/user-admin.js'
import { buildBrandingView, brandingEtag, etagMatches } from '../lib/branding.js'
import type { Company, CompanyLogoDoc } from '../types.js'

/** Lecturas puntuales (sin `readDatabase()`): una consulta por usuario y otra por empresa. */
export type CompanyReadStore = {
  getUserCompanyId(userId: string): Promise<string>
  getCompany(companyId: string): Promise<Company | null>
  getLogo(companyId: string): Promise<CompanyLogoDoc | null>
}

export const mongoCompanyReadStore: CompanyReadStore = {
  async getUserCompanyId(userId) {
    const { getUsersCollection } = await import('../lib/mongodb.js')
    const u = (await (await getUsersCollection()).findOne({ id: userId } as never, { projection: { _id: 0, companyId: 1 } })) as { companyId?: string } | null
    return u?.companyId ?? ''
  },
  async getCompany(companyId) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    return (await (await getCompaniesCollection()).findOne({ id: companyId } as never, { projection: { _id: 0 } })) as Company | null
  },
  async getLogo(companyId) {
    const { getCompanyLogosCollection } = await import('../lib/mongodb.js')
    return (await (await getCompanyLogosCollection()).findOne({ companyId } as never, { projection: { _id: 0 } })) as CompanyLogoDoc | null
  },
}

/**
 * Lecturas de la empresa propia (cualquier usuario autenticado):
 *  GET /me           → la empresa (antes cargaba TODA la base en cada llamada)
 *  GET /me/branding  → marca (color y logo) con ETag; 304 con If-None-Match
 */
export function createCompanyMeRouter(store: CompanyReadStore = mongoCompanyReadStore): Router {
  const router = Router()

  router.get('/me', async (request, response) => {
    const companyId = await store.getUserCompanyId(request.authUser!.userId)
    const company = companyId ? await store.getCompany(companyId) : null
    if (!company) {
      response.status(404).json({ message: 'Empresa no encontrada.' })
      return
    }
    response.json(company)
  })

  router.get('/me/branding', async (request, response) => {
    const companyId = await store.getUserCompanyId(request.authUser!.userId)
    const company = companyId ? await store.getCompany(companyId) : null
    if (!company) {
      response.status(404).json({ code: 'COMPANY_NOT_FOUND', message: 'Empresa no encontrada.' })
      return
    }
    const logo = company.branding?.logoVersion ? await store.getLogo(companyId) : null
    const view = buildBrandingView(company, logo)
    const etag = brandingEtag(view)
    response.setHeader('ETag', etag)
    response.setHeader('Cache-Control', 'private, no-cache')
    if (etagMatches(request.headers['if-none-match'], etag)) {
      response.status(304).end()
      return
    }
    response.json(view)
  })

  return router
}

export const companiesRouter = Router()

companiesRouter.use(requireAuth)
companiesRouter.use(createCompanyMeRouter())

companiesRouter.get('/summary', requireRole(['admin']), async (request, response) => {
  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)

  const summary = {
    empresa: db.companies.find((company) => company.id === companyId),
    totalUsuarios: db.users.filter((user) => user.companyId === companyId).length,
    totalPuestos: db.positions.filter((position) => position.companyId === companyId)
      .length,
    totalTurnos: db.turns.filter((turn) => turn.companyId === companyId).length,
  }

  response.json(summary)
})

companiesRouter.get('/management', async (request, response) => {
  const db = await readDatabase()
  const currentUser = db.users.find((item) => item.id === request.authUser!.userId)
  const companyId = resolveCompanyIdForUser(db, currentUser)

  const company = db.companies.find((item) => item.id === companyId) ?? null
  const positions = db.positions.filter((item) => item.companyId === companyId)
  const users = db.users.filter((item) => item.companyId === companyId)
  const locations = db.locations.filter((item) => item.companyId === companyId)
  const invitations = db.userInvitations
    .filter((item) => item.companyId === companyId)
    .map((item) => ({
      ...item,
      invitePath: `/registro-integrante/${item.token}`,
    }))
  const turns = db.turns.filter((item) => item.companyId === companyId)

  response.json({
    company,
    currentUser: currentUser
      ? {
          id: currentUser.id,
          companyId,
          role: currentUser.role,
          positionId: currentUser.positionId,
          allowedModules: resolveAllowedModules(db, currentUser),
        }
      : null,
    summary: {
      totalUsuarios: users.length,
      totalPuestos: positions.length,
      totalUbicaciones: locations.length,
      totalInvitaciones: invitations.length,
      totalTurnos: turns.length,
    },
    positions,
    // Sin hashes de contraseña ni datos biométricos (antes viajaban completos).
    users: users.map(publicUser),
    locations,
    invitations,
    turns,
  })
})
