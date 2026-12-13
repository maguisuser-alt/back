/**
 * Configuración de la empresa (solo admin) — plan 2026-12-13, ADR 0008–0013.
 *
 *  GET   /settings                    ajustes + `lastChange`
 *  PATCH /settings                    lista blanca, validación por módulo y tipo, escritura puntual (`$set` por clave)
 *  GET   /settings/audit              historial de cambios (≤ 50)
 *  PUT   /settings/branding           color de la empresa (concurrencia optimista por `version`)
 *  PUT|DELETE /settings/branding/logo logo PNG/JPG (≤ 96 KB)
 *  GET|PUT /settings/tracer-features  puente de trazabilidad: solo lo que el root permitió
 *
 * La empresa sale SIEMPRE del usuario autenticado, nunca del cuerpo ni de la query. El almacén y el puente de
 * trazabilidad son inyectables para probar las rutas sin Mongo.
 */
import { Router, type Request, type Response } from 'express'
import { getDefaultModulesByType } from '../lib/access.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import type {
  Company, CompanyBranding, CompanyLogoDoc, ConfigAuditArea, ConfigAuditDoc,
} from '../types.js'
import { buildSettingsUpdate, validateSettingsPatch } from '../lib/company-settings.js'
import {
  diffChanges, insertConfigAudit, lastConfigChange, listConfigAudit, maskEmailList, recordConfigAudit, toLastChange,
  actorLabel, type LastChange,
} from '../lib/config-audit.js'
import { buildBrandingView, parseLogoDataUrl, validatePrimaryColor } from '../lib/branding.js'
import { validateTracerPut } from '../lib/tracer-bridge.js'
import {
  ADMIN_TRACER_KEYS, applyAdminFeatures, buildAdminView, readFeatureView, type AdminTracerKey, type FeatureView,
} from '../../trazabilidad/lib/tracer-features-admin.js'

export type SettingsUser = { id: string; companyId: string; nombreCompleto?: string }

export type CompanySettingsStore = {
  getUser(userId: string): Promise<SettingsUser | null>
  getCompany(companyId: string): Promise<Company | null>
  /** `$set`/`$unset` de rutas `settings.<clave>` solamente. Devuelve la empresa ya actualizada (o null). */
  patchSettings(companyId: string, update: { $set?: Record<string, unknown>; $unset?: Record<string, ''> }): Promise<Company | null>
  /** Escritura condicional por versión (0 = sin marca). Devuelve false si otra persona cambió antes. */
  casBranding(companyId: string, expectedVersion: number, next: CompanyBranding): Promise<boolean>
  getLogo(companyId: string): Promise<CompanyLogoDoc | null>
  putLogo(doc: CompanyLogoDoc): Promise<void>
  deleteLogo(companyId: string): Promise<void>
  insertAudit(doc: ConfigAuditDoc): Promise<void>
  listAudit(companyId: string, area: ConfigAuditArea | undefined, limit: number): Promise<ConfigAuditDoc[]>
  lastAudit(companyId: string, areas?: ConfigAuditArea[]): Promise<ConfigAuditDoc | null>
}

export type TracerBridge = {
  readView(companyId: string): Promise<FeatureView>
  apply(companyId: string, patch: Partial<Record<AdminTracerKey, boolean>>, emailTo?: string): Promise<void>
}

export const mongoSettingsStore: CompanySettingsStore = {
  async getUser(userId) {
    const { getUsersCollection } = await import('../lib/mongodb.js')
    return (await (await getUsersCollection()).findOne({ id: userId } as never, { projection: { _id: 0, id: 1, companyId: 1, nombreCompleto: 1 } })) as SettingsUser | null
  },
  async getCompany(companyId) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    return (await (await getCompaniesCollection()).findOne({ id: companyId } as never, { projection: { _id: 0 } })) as Company | null
  },
  async patchSettings(companyId, update) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    // Solo rutas settings.<clave>: nunca se reescribe el documento completo (no pisa enabledModules del root).
    const res = await (await getCompaniesCollection()).findOneAndUpdate(
      { id: companyId } as never, update as never, { returnDocument: 'after', projection: { _id: 0 } },
    )
    return res as unknown as Company | null
  },
  async casBranding(companyId, expectedVersion, next) {
    const { getCompaniesCollection } = await import('../lib/mongodb.js')
    const filter: Record<string, unknown> = { id: companyId }
    // Sin marca = campo ausente o null (el cliente de Mongo guarda null por undefined).
    if (expectedVersion === 0) filter['branding.version'] = null
    else filter['branding.version'] = expectedVersion
    const res = await (await getCompaniesCollection()).updateOne(filter as never, { $set: { branding: next } } as never)
    return res.matchedCount === 1
  },
  async getLogo(companyId) {
    const { getCompanyLogosCollection } = await import('../lib/mongodb.js')
    return (await (await getCompanyLogosCollection()).findOne({ companyId } as never, { projection: { _id: 0 } })) as CompanyLogoDoc | null
  },
  async putLogo(doc) {
    const { getCompanyLogosCollection } = await import('../lib/mongodb.js')
    await (await getCompanyLogosCollection()).replaceOne({ companyId: doc.companyId } as never, { ...doc } as never, { upsert: true })
  },
  async deleteLogo(companyId) {
    const { getCompanyLogosCollection } = await import('../lib/mongodb.js')
    await (await getCompanyLogosCollection()).deleteOne({ companyId } as never)
  },
  insertAudit: insertConfigAudit,
  listAudit: listConfigAudit,
  lastAudit: lastConfigChange,
}

export const defaultTracerBridge: TracerBridge = {
  readView: (companyId) => readFeatureView(companyId),
  apply: (companyId, patch, emailTo) => applyAdminFeatures(companyId, patch, emailTo),
}

const AUDIT_AREAS: readonly ConfigAuditArea[] = ['settings', 'branding', 'logo', 'tracer-features', 'root-tracer', 'positions']

type Ctx = { companyId: string; company: Company; userId: string; actorName?: string }

export function createSettingsRouter(
  store: CompanySettingsStore = mongoSettingsStore,
  tracer: TracerBridge = defaultTracerBridge,
): Router {
  const router = Router()
  router.use(requireAuth, requireRole(['admin']))

  const fail = (res: Response, status: number, code: string, message: string, details?: unknown) => {
    res.status(status).json({ code, message, ...(details !== undefined ? { details } : {}) })
  }

  /** Empresa del usuario autenticado (de la base, no del cuerpo). Responde 404 y devuelve null si no existe. */
  async function loadCtx(req: Request, res: Response): Promise<Ctx | null> {
    const userId = req.authUser!.userId
    const user = await store.getUser(userId)
    const company = user?.companyId ? await store.getCompany(user.companyId) : null
    if (!user || !company) {
      fail(res, 404, 'COMPANY_NOT_FOUND', 'Empresa no encontrada.')
      return null
    }
    return { companyId: company.id, company, userId, actorName: user.nombreCompleto }
  }

  const modulesOf = (c: Company): string[] => [...(c.enabledModules ?? getDefaultModulesByType(c.tipo))]

  /** Auditoría de buen esfuerzo: nunca hace fallar la operación. */
  const audit = (ctx: Ctx, area: ConfigAuditArea, changes: ConfigAuditDoc['changes']) =>
    recordConfigAudit(store, { companyId: ctx.companyId, area, actorUserId: ctx.userId, actorName: ctx.actorName, changes })

  async function safeLastChange(companyId: string, areas?: ConfigAuditArea[]): Promise<LastChange | null> {
    try { return toLastChange(await store.lastAudit(companyId, areas)) } catch { return null }
  }

  // ── GET /settings ──────────────────────────────────────────────────────────
  router.get('/', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    res.json({
      tipo: ctx.company.tipo,
      enabledModules: ctx.company.enabledModules,
      settings: ctx.company.settings,
      lastChange: await safeLastChange(ctx.companyId),
    })
  })

  // ── PATCH /settings ────────────────────────────────────────────────────────
  router.patch('/', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    const plan = validateSettingsPatch(req.body, {
      tipo: ctx.company.tipo, modules: modulesOf(ctx.company), current: ctx.company.settings,
    })
    if (!plan.ok) { fail(res, plan.status, plan.code, plan.message, plan.details); return }

    let company: Company = ctx.company
    const update = buildSettingsUpdate(plan)
    if (update) {
      const updated = await store.patchSettings(ctx.companyId, update)
      if (!updated) { fail(res, 404, 'COMPANY_NOT_FOUND', 'Empresa no encontrada.'); return }
      company = updated
      await audit(ctx, 'settings', plan.changes)
    }
    res.json({
      message: 'Configuración actualizada correctamente.',
      tipo: company.tipo,
      enabledModules: company.enabledModules,
      settings: company.settings,
      lastChange: await safeLastChange(ctx.companyId),
      ...(plan.ignoredKeys.length ? { ignoredKeys: plan.ignoredKeys } : {}),
    })
  })

  // ── GET /settings/audit ────────────────────────────────────────────────────
  router.get('/audit', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    const areaRaw = typeof req.query.area === 'string' && req.query.area ? req.query.area : undefined
    if (areaRaw && !AUDIT_AREAS.includes(areaRaw as ConfigAuditArea)) {
      fail(res, 400, 'INVALID_BODY', 'El área indicada no es válida.')
      return
    }
    const limitRaw = Number(req.query.limit)
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(Math.floor(limitRaw), 50) : 20
    const rows = await store.listAudit(ctx.companyId, areaRaw as ConfigAuditArea | undefined, limit)
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      items: rows.map((r) => ({ area: r.area, actorName: actorLabel(r), changes: r.changes, at: r.at })),
    })
  })

  // ── Marca ──────────────────────────────────────────────────────────────────
  const conflict = async (res: Response, companyId: string) => {
    const fresh = await store.getCompany(companyId)
    const logo = fresh?.branding?.logoVersion ? await store.getLogo(companyId) : null
    const current = fresh ? buildBrandingView(fresh, logo) : null
    fail(res, 409, 'VERSION_CONFLICT', 'Otra persona cambió la apariencia. Recargamos los valores actuales.', { current })
  }
  const parseExpected = (body: unknown): number | null => {
    const v = (body as Record<string, unknown> | null | undefined)?.expectedVersion
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
  }
  const nextBranding = (prev: CompanyBranding | undefined, ctx: Ctx, change: { primaryColor?: string | null; logoVersion?: number | null }): CompanyBranding => {
    const primaryColor = change.primaryColor === undefined ? prev?.primaryColor : (change.primaryColor ?? undefined)
    const logoVersion = change.logoVersion === undefined ? prev?.logoVersion : (change.logoVersion ?? undefined)
    // Sin undefined: el cliente de Mongo lo guardaría como null.
    return {
      ...(primaryColor ? { primaryColor } : {}),
      ...(logoVersion ? { logoVersion } : {}),
      version: (prev?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      updatedByUserId: ctx.userId,
    }
  }

  router.put('/branding', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    const body = (req.body ?? {}) as Record<string, unknown>
    if (!('primaryColor' in body)) { fail(res, 400, 'INVALID_BODY', 'El cuerpo de la petición no es válido.'); return }
    const color = validatePrimaryColor(body.primaryColor)
    if (!color.ok) { fail(res, 400, color.code, color.message); return }
    const expected = parseExpected(body)
    if (expected === null) { fail(res, 400, 'INVALID_BODY', 'Falta la versión que estás editando (expectedVersion).'); return }

    const prev = ctx.company.branding
    const logo = prev?.logoVersion ? await store.getLogo(ctx.companyId) : null
    if ((prev?.version ?? 0) === expected && (prev?.primaryColor ?? null) === color.value) {
      res.json(buildBrandingView(ctx.company, logo)) // nada que cambiar: sin escritura ni auditoría
      return
    }
    const next = nextBranding(prev, ctx, { primaryColor: color.value })
    if (!(await store.casBranding(ctx.companyId, expected, next))) { await conflict(res, ctx.companyId); return }
    await audit(ctx, 'branding', [{ key: 'primaryColor', before: prev?.primaryColor ?? null, after: color.value }])
    res.json(buildBrandingView({ id: ctx.companyId, branding: next }, logo))
  })

  router.put('/branding/logo', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    const expected = parseExpected(req.body)
    if (expected === null) { fail(res, 400, 'INVALID_BODY', 'Falta la versión que estás editando (expectedVersion).'); return }
    const parsed = parseLogoDataUrl((req.body as Record<string, unknown> | undefined)?.dataUrl)
    if (!parsed.ok) { fail(res, parsed.status, parsed.code, parsed.message); return }

    const prev = ctx.company.branding
    const logoVersion = (prev?.logoVersion ?? 0) + 1
    const next = nextBranding(prev, ctx, { logoVersion })
    // Primero la versión de la marca (condicional) y después los bytes: si el segundo paso falla, la vista no
    // muestra un logo huérfano porque exige que las versiones coincidan.
    if (!(await store.casBranding(ctx.companyId, expected, next))) { await conflict(res, ctx.companyId); return }
    const doc: CompanyLogoDoc = {
      companyId: ctx.companyId, mime: parsed.mime, data: parsed.data, width: parsed.width, height: parsed.height,
      version: logoVersion, updatedAt: next.updatedAt, updatedByUserId: ctx.userId,
    }
    await store.putLogo(doc)
    await audit(ctx, 'logo', [{ key: 'logoVersion', before: prev?.logoVersion ?? 0, after: logoVersion }])
    res.json(buildBrandingView({ id: ctx.companyId, branding: next }, doc))
  })

  router.delete('/branding/logo', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    // Sin cuerpo en DELETE: la versión llega en la query (?expectedVersion=) o, si el cliente la manda, en el cuerpo.
    const q = Number(req.query.expectedVersion)
    const expected = req.query.expectedVersion !== undefined
      ? (Number.isInteger(q) && q >= 0 ? q : null)
      : parseExpected(req.body)
    if (expected === null) { fail(res, 400, 'INVALID_BODY', 'Falta la versión que estás editando (expectedVersion).'); return }
    const prev = ctx.company.branding
    if (!prev?.logoVersion) {
      res.json(buildBrandingView(ctx.company, null)) // ya no hay logo: idempotente
      return
    }
    const next = nextBranding(prev, ctx, { logoVersion: null })
    if (!(await store.casBranding(ctx.companyId, expected, next))) { await conflict(res, ctx.companyId); return }
    await store.deleteLogo(ctx.companyId)
    await audit(ctx, 'logo', [{ key: 'logoVersion', before: prev.logoVersion, after: 0 }])
    res.json(buildBrandingView({ id: ctx.companyId, branding: next }, null))
  })

  // ── Puente de trazabilidad ─────────────────────────────────────────────────
  const tracerAreas: ConfigAuditArea[] = ['tracer-features', 'root-tracer']

  async function tracerView(ctx: Ctx) {
    const available = modulesOf(ctx.company).includes('trazabilidad')
    const lastChange = await safeLastChange(ctx.companyId, tracerAreas)
    const view = available ? await tracer.readView(ctx.companyId) : null
    return {
      view,
      admin: view
        ? buildAdminView(view, { available, lastChange: lastChange && { at: lastChange.at, actorName: lastChange.actorName } })
        : buildAdminView({} as FeatureView, { available: false, lastChange: lastChange && { at: lastChange.at, actorName: lastChange.actorName } }),
    }
  }

  router.get('/tracer-features', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    res.setHeader('Cache-Control', 'no-store')
    res.json((await tracerView(ctx)).admin)
  })

  router.put('/tracer-features', async (req, res) => {
    const ctx = await loadCtx(req, res)
    if (!ctx) return
    const plan = validateTracerPut(req.body)
    if (!plan.ok) { fail(res, plan.status, plan.code, plan.message, plan.details); return }
    if (!modulesOf(ctx.company).includes('trazabilidad')) {
      fail(res, 409, 'TRAZABILIDAD_DISABLED', 'Tu empresa no tiene Trazabilidad activa.')
      return
    }
    const before = await tracer.readView(ctx.companyId)
    const notAllowed: string[] = Object.keys(plan.features).filter((k) => !before.allowed[k as AdminTracerKey])
    if (plan.emailTo !== undefined && !before.allowed.sendEmail) notAllowed.push('emailTo')
    if (notAllowed.length) {
      fail(res, 403, 'FEATURE_NOT_ALLOWED', 'Una de las opciones ya no está disponible en tu plan. Actualizamos la lista.', { keys: notAllowed })
      return
    }

    if (Object.keys(plan.features).length || plan.emailTo !== undefined) {
      await tracer.apply(ctx.companyId, plan.features, plan.emailTo)
    }
    const afterView = await tracer.readView(ctx.companyId)

    // Auditoría: solo lo que cambió de verdad (valor efectivo), con el correo enmascarado.
    const pick = (v: FeatureView) => {
      const out: Record<string, unknown> = {}
      for (const k of ADMIN_TRACER_KEYS) if (v.allowed[k]) out[k] = v.effective[k]
      if (v.allowed.sendEmail) out.emailTo = v.emailTo
      return out
    }
    await audit(ctx, 'tracer-features', diffChanges(pick(before), pick(afterView), { emailTo: (v) => maskEmailList(String(v ?? '')) }))

    res.setHeader('Cache-Control', 'no-store')
    res.json((await tracerView(ctx)).admin)
  })

  /**
   * GET /settings/modules-available — lista todos los módulos disponibles según el tipo
   */
  router.get('/modules-available', async (request, response) => {
    const ctx = await loadCtx(request, response)
    if (!ctx) return
    const company = ctx.company

    const empresaModules = [
      { id: 'dashboard', label: 'Inicio', description: 'Vista principal con resumen.' },
      { id: 'turnos-fijos', label: 'Turnos fijos', description: 'Control de entradas y salidas en horarios rígidos.' },
      { id: 'turnos-rotativos', label: 'Turnos rotativos', description: 'Asignación dinámica mañana/tarde/noche.' },
      { id: 'horas-extras-recargos', label: 'Horas extras y recargos', description: 'Recargos nocturnos, dominicales y festivos.' },
      { id: 'geolocalizacion', label: 'Geolocalización', description: 'Validación GPS contra puntos de operación.' },
      { id: 'permisos-ausencias', label: 'Permisos y ausencias', description: 'Licencias, vacaciones e incapacidades.' },
      { id: 'biometria-facial', label: 'Biometría / facial', description: 'Registro con WebAuthn o foto facial.' },
      { id: 'teletrabajo', label: 'Teletrabajo', description: 'Fichaje virtual desde cualquier lugar.' },
      { id: 'facturacion', label: 'Facturación', description: 'Cuentas de cobro con desglose por tipo de día.' },
      { id: 'informes', label: 'Informes', description: 'Reportes exportables.' },
      { id: 'configuracion', label: 'Configuración', description: 'Gestión de cargos, ubicaciones y usuarios.' },
    ]

    const academiaModules = [
      { id: 'dashboard', label: 'Inicio', description: 'Vista principal con resumen.' },
      { id: 'asistencia-clase', label: 'Asistencia por clase', description: 'Pase de lista por asignatura.' },
      { id: 'codigo-qr', label: 'Código QR', description: 'QR dinámico para confirmar presencia.' },
      { id: 'asistencia-docente', label: 'Asistencia docente', description: 'Verificación de horas cátedra.' },
      { id: 'porcentaje-asistencia', label: '% mínimo asistencia', description: 'Control de faltas para aprobación.' },
      { id: 'justificaciones', label: 'Justificaciones', description: 'Excusas médicas o institucionales.' },
      { id: 'alertas-inasistencia', label: 'Alertas inasistencia', description: 'Notificaciones por faltas consecutivas.' },
      { id: 'eventos-talleres', label: 'Eventos y talleres', description: 'Actividades extracurriculares.' },
      { id: 'informes', label: 'Informes', description: 'Reportes académicos.' },
      { id: 'configuracion', label: 'Configuración', description: 'Materias, horarios, sedes.' },
    ]

    const availableRoles = company.tipo === 'academia'
      ? [
          { id: 'admin', label: 'Administrador', description: 'Acceso total a la plataforma.' },
          { id: 'docente', label: 'Docente', description: 'Gestiona asistencia de clases y calificaciones.' },
          { id: 'estudiante', label: 'Estudiante', description: 'Registra asistencia y consulta su estado.' },
        ]
      : [
          { id: 'admin', label: 'Administrador', description: 'Acceso total a la plataforma.' },
          { id: 'supervisor', label: 'Supervisor', description: 'Confirma asistencia del equipo operativo.' },
          { id: 'operativo', label: 'Operativo', description: 'Marca asistencia y consulta sus turnos.' },
        ]

    response.json({
      tipo: company.tipo,
      modules: company.tipo === 'academia' ? academiaModules : empresaModules,
      enabled: company.enabledModules,
      roles: availableRoles,
    })
  })

  return router
}

export const settingsRouter = createSettingsRouter()
