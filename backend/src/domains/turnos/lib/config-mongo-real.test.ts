/**
 * Configuración de empresa contra un Mongo real (plan §10): PATCH /settings concurrente con el root, marca con
 * versión, logo, auditoría, índices y la migración de trazabilidad (ADR 0010) con datos que imitan producción.
 * Se SALTA sin MONGODB_TEST_URI. Usa bases propias que se eliminan al terminar.
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const SUFFIX = `${process.pid}_${Date.now()}`
const DB_T = `klock_cfg_turnos_${SUFFIX}`
const DB_Z = `klock_cfg_traz_${SUFFIX}`

let core: typeof import('../../../core/mongo.ts')
let mdb: typeof import('./mongodb.ts')
let signToken: typeof import('./auth.ts').signToken
let server: Server
let base = ''
let tracerCompanyCollection: () => Promise<any>

before(async () => {
  if (skip) return
  process.env.JWT_SECRET = 'jwt-config-real'
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB_T
  process.env.MONGODB_DB_TRAZABILIDAD = DB_Z
  core = await import('../../../core/mongo.ts')
  mdb = await import('./mongodb.ts')
  ;({ signToken } = await import('./auth.ts'))
  await mdb.ensureTurnosIndexes()
  const { settingsRouter } = await import('../routes/settings.ts')
  const { companiesRouter } = await import('../routes/companies.ts')
  const { rootRouter } = await import('../routes/root.ts')
  const { authRouter } = await import('../routes/auth.ts')
  const { settingsRouter: tracerSettings } = await import('../../trazabilidad/routes/settings.ts')
  const { connectToMongo } = await import('../../trazabilidad/lib/mongodb.ts')
  await connectToMongo()
  tracerCompanyCollection = async () => (await core.getDb('trazabilidad')).collection('company_settings')
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.use('/turnos/api/settings', settingsRouter)
  app.use('/turnos/api/companies', companiesRouter)
  app.use('/turnos/api/root', rootRouter)
  app.use('/turnos/api/auth', authRouter)
  // trazabilidad: la sesión llega por cabecera simulada (lo que deja requireToken)
  app.use('/traz/api/settings', (req, _res, next) => { const s = req.header('x-sess'); if (s) req.session = JSON.parse(s); next() }, tracerSettings)
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => {
  if (skip) return
  await new Promise((r) => server.close(r))
  await (await core.getDb('turnos')).dropDatabase()
  await (await core.getDb('trazabilidad')).dropDatabase()
  await core.closeMongo()
})

const ALL = ['dashboard', 'turnos-fijos', 'biometria-facial', 'geolocalizacion', 'horas-extras-recargos', 'trazabilidad', 'whatsapp-turnos']
const adminTok = () => signToken({ userId: 'admin1', companyId: 'c1', role: 'admin' } as never)
const opTok = () => signToken({ userId: 'op1', companyId: 'c1', role: 'operativo' } as never)
const rootTok = () => signToken({ userId: 'root', companyId: 'root', role: 'root' } as never)
const api = (path: string, init: { method?: string; tok?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(`${base}/turnos/api${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${init.tok ?? adminTok()}`, ...(init.headers ?? {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
const traz = (path: string, init: { method?: string; sess?: object; body?: unknown } = {}) =>
  fetch(`${base}/traz/api/settings${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.sess ? { 'x-sess': JSON.stringify(init.sess) } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
const json = async (r: Response) => (await r.json()) as any

beforeEach(async () => {
  if (skip) return
  const db = await core.getDb('turnos')
  await Promise.all(['companies', 'users', 'configAudit', 'company_logos'].map((c) => db.collection(c).deleteMany({})))
  await (await tracerCompanyCollection()).deleteMany({})
  await db.collection('companies').insertMany([
    // c1: documento "viejo": sin branding; billingRateDefault null como lo guarda el cliente
    { id: 'c1', nombre: 'Logística', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ALL, settings: { requireBiometric: true, requirePhoto: true, requireLocationValidation: true, allowAutoCloseMinutes: 30, defaultConfirmHoursLimit: 4, timezone: 'America/Bogota', billingRateDefault: null, recargoNocturno: 35, recargoFestivo: 100, jornadaOrdinaria: 8, permitirTeletrabajo: false, permitirPermutaTurnos: false } },
    { id: 'c2', nombre: 'Otra', nit: '2', correo: 'o@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ['dashboard'], settings: { timezone: 'America/Bogota', requirePhoto: true } },
  ] as never)
  await db.collection('users').insertMany([
    { id: 'admin1', companyId: 'c1', role: 'admin', nombreCompleto: 'Ana Admin', activa: true },
    { id: 'op1', companyId: 'c1', role: 'operativo', nombreCompleto: 'Olga', activa: true },
    { id: 'admin2', companyId: 'c2', role: 'admin', nombreCompleto: 'Beto', activa: true },
  ] as never)
})

test('ensureTurnosIndexes crea configAudit y company_logos y es idempotente (también en paralelo)', { skip }, async () => {
  await Promise.all([mdb.ensureTurnosIndexes(), mdb.ensureTurnosIndexes()])
  const db = await core.getDb('turnos')
  const key = (list: any[], k: string) => list.find((i) => Object.keys(i.key).join('+') === k)
  assert.ok(key(await db.collection('configAudit').indexes(), 'companyId+at'))
  assert.equal(key(await db.collection('company_logos').indexes(), 'companyId')?.unique, true)
})

test('PATCH /settings concurrente con PATCH /root/.../modules no revierte enabledModules ni pierde campos', { skip }, async () => {
  const jobs: Promise<Response>[] = []
  const fields = [
    { requirePhoto: false }, { recargoNocturno: 40 }, { recargoFestivo: 120 }, { jornadaOrdinaria: 7.5 }, { permitirPermutaTurnos: true },
    { allowAutoCloseMinutes: 45 }, { defaultConfirmHoursLimit: 6 }, { timezone: 'America/Lima' }, { permitirTeletrabajo: true }, { requireBiometric: false },
  ]
  const finalModules = ['dashboard', 'turnos-fijos', 'trazabilidad']
  for (let i = 0; i < fields.length; i++) {
    jobs.push(api('/settings', { method: 'PATCH', body: { settings: fields[i] } }))
    // el root cambia módulos mientras tanto; el último queda como definitivo
    jobs.push(api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: { enabledModules: i === fields.length - 1 ? finalModules : ALL } }))
  }
  const res = await Promise.all(jobs)
  // puede haber 403 SETTING_NOT_AVAILABLE si el root ya quitó un módulo: es el comportamiento correcto
  for (const r of res) assert.ok([200, 403].includes(r.status), `estado ${r.status}`)
  // el último cambio del root se aplicó en una pasada final y ningún PATCH lo revierte
  const last = await api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: { enabledModules: finalModules } })
  assert.equal(last.status, 200)
  const c = await (await core.getDb('turnos')).collection('companies').findOne({ id: 'c1' }) as any
  assert.deepEqual(c.enabledModules, finalModules)
  // los campos sin módulo asociado y ya aceptados siguen ahí
  assert.equal(c.settings.timezone, 'America/Lima')
  assert.equal(c.settings.permitirPermutaTurnos, true)
  assert.equal(c.settings.allowAutoCloseMinutes, 45)
})

test('el PATCH ya no reescribe el documento: un cambio del root entre lectura y escritura sobrevive', { skip }, async () => {
  // Reproduce el hueco del código anterior: el admin leyó la empresa, el root cambia módulos y el admin guarda.
  const { mongoSettingsStore } = await import('../routes/settings.ts')
  const stale = await mongoSettingsStore.getCompany('c1')
  await (await core.getDb('turnos')).collection('companies').updateOne({ id: 'c1' }, { $set: { enabledModules: ['dashboard'] } })
  const updated = await mongoSettingsStore.patchSettings('c1', { $set: { 'settings.permitirPermutaTurnos': true } })
  assert.ok(stale)
  assert.deepEqual(updated?.enabledModules, ['dashboard'])
  assert.equal(updated?.settings.permitirPermutaTurnos, true)
  assert.equal(updated?.settings.recargoNocturno, 35)
})

test('PATCH de TurnSwapPanel contra Mongo real + auditoría y lastChange; operativo 403', { skip }, async () => {
  const r = await api('/settings', { method: 'PATCH', body: { settings: { permitirPermutaTurnos: true } } })
  assert.equal(r.status, 200)
  const b = await json(r)
  assert.equal(b.settings.permitirPermutaTurnos, true)
  assert.equal(b.lastChange.actorName, 'Ana Admin')
  const audit = await (await core.getDb('turnos')).collection('configAudit').find({ companyId: 'c1' }).toArray() as any[]
  assert.equal(audit.length, 1)
  assert.deepEqual(audit[0].changes, [{ key: 'permitirPermutaTurnos', before: false, after: true }])
  const g = await json(await api('/settings'))
  assert.equal(g.lastChange.area, 'settings')
  assert.equal((await api('/settings', { method: 'PATCH', tok: opTok(), body: { settings: { requirePhoto: false } } })).status, 403)
  // null en un opcional con valor lo quita del documento; billingRateDefault ya era null: no se audita
  const n = await api('/settings', { method: 'PATCH', body: { settings: { recargoNocturno: null, billingRateDefault: null } } })
  assert.equal(n.status, 403) // c1 tiene 'facturacion' apagada: billingRateDefault no está disponible
  const n2 = await api('/settings', { method: 'PATCH', body: { settings: { recargoNocturno: null } } })
  assert.equal(n2.status, 200)
  const doc = await (await core.getDb('turnos')).collection('companies').findOne({ id: 'c1' }) as any
  assert.equal('recargoNocturno' in doc.settings, false)
  const hist = await json(await api('/settings/audit?limit=5'))
  assert.equal(hist.items.length, 2)
  assert.equal(hist.items[0].changes[0].key, 'recargoNocturno')
})

test('marca: documento sin branding y con branding:null, versión concurrente, restablecer y sesión', { skip }, async () => {
  const col = (await core.getDb('turnos')).collection('companies')
  // c1 sin campo; c2 con branding null (el cliente guarda null por undefined)
  await col.updateOne({ id: 'c2' }, { $set: { branding: null } })
  const v0 = await json(await api('/companies/me/branding'))
  assert.deepEqual(v0, { companyId: 'c1', primaryColor: null, version: 0, logo: null, updatedAt: null })

  const sess0 = await json(await api('/auth/session'))
  assert.deepEqual(sess0.company.branding, { primaryColor: null, version: 0, logoVersion: 0 })

  const race = await Promise.all([
    api('/settings/branding', { method: 'PUT', body: { primaryColor: '#0e7c66', expectedVersion: 0 } }),
    api('/settings/branding', { method: 'PUT', body: { primaryColor: '#FFEB3B', expectedVersion: 0 } }),
  ])
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409])
  const loser = await json(race.find((r) => r.status === 409)!)
  assert.equal(loser.code, 'VERSION_CONFLICT')
  assert.equal(loser.details.current.version, 1)
  const saved = await col.findOne({ id: 'c1' }) as any
  assert.equal(saved.branding.version, 1)
  assert.match(saved.branding.primaryColor, /^#[0-9A-F]{6}$/)

  // la sesión cambia de versión al cambiar el color (session-sync recarga la marca)
  const sess1 = await json(await api('/auth/session'))
  assert.equal(sess1.company.branding.version, 1)
  assert.notEqual(sess1.version, sess0.version)

  // el admin de otra empresa con branding:null también puede guardar (expectedVersion 0)
  const t2 = signToken({ userId: 'admin2', companyId: 'c2', role: 'admin' } as never)
  assert.equal((await api('/settings/branding', { method: 'PUT', tok: t2, body: { primaryColor: '#123456', expectedVersion: 0 } })).status, 200)

  const reset = await api('/settings/branding', { method: 'PUT', body: { primaryColor: null, expectedVersion: 1 } })
  assert.equal((await json(reset)).primaryColor, null)
  const raw = await col.findOne({ id: 'c1' }) as any
  assert.equal(raw.branding.version, 2)
  assert.equal('primaryColor' in raw.branding, false)
  assert.equal((await json(await api('/auth/session'))).company.branding.primaryColor, null)
})

test('logo: guardado, ETag/304, reemplazo y borrado contra la colección company_logos', { skip }, async () => {
  const crc = Buffer.alloc(4)
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type, 'latin1'), data, crc]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(64, 0); ihdr.writeUInt32BE(32, 4)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([1])), chunk('IEND', Buffer.alloc(0))])
  const put = await api('/settings/branding/logo', { method: 'PUT', body: { dataUrl: `data:image/png;base64,${png.toString('base64')}`, expectedVersion: 0 } })
  assert.equal(put.status, 200)
  const db = await core.getDb('turnos')
  assert.equal(await db.collection('company_logos').countDocuments({ companyId: 'c1' }), 1)
  const get = await api('/companies/me/branding')
  assert.equal(get.headers.get('etag'), '"b1-l1"')
  assert.equal((await json(get)).logo.width, 64)
  assert.equal((await api('/companies/me/branding', { headers: { 'if-none-match': '"b1-l1"' } })).status, 304)
  const again = await api('/settings/branding/logo', { method: 'PUT', body: { dataUrl: `data:image/png;base64,${png.toString('base64')}`, expectedVersion: 1 } })
  assert.equal((await json(again)).logo.version, 2)
  assert.equal(await db.collection('company_logos').countDocuments({ companyId: 'c1' }), 1) // reemplaza, no duplica
  const sess = await json(await api('/auth/session'))
  assert.equal(sess.company.branding.logoVersion, 2)
  assert.equal(JSON.stringify(sess).includes('base64'), false) // la sesión no lleva el logo
  const del = await api('/settings/branding/logo?expectedVersion=2', { method: 'DELETE' })
  assert.equal((await json(del)).logo, null)
  assert.equal(await db.collection('company_logos').countDocuments({ companyId: 'c1' }), 0)
})

// ── Migración de trazabilidad (ADR 0010) ──────────────────────────────────────
const ALLOWED_PROD = {
  // Lo que escribía el código anterior al conceder: todas las claves con su valor
  sheetsEnabled: false, activityLog: true, sendEmail: true, whatsappTrazabilidad: false, whatsappUnified: true, whatsappAudio: false,
  whatsappCatalog: false, whatsappDocument: false, markerEditor: true, registrarActividad: true, scannerEnabled: true, addProduct: true,
  selectImage: true, pasteImage: true, locationsEnabled: true, watermark: true, watermarkDate: true, watermarkTime: true, watermarkLocation: true,
}
/** Panel root VIEJO: no envía locationsEnabled ni watermark*. */
const oldPanelBody = (over: Record<string, unknown> = {}) => {
  const { locationsEnabled, watermark, watermarkDate, watermarkTime, watermarkLocation, ...rest } = ALLOWED_PROD
  return { ...rest, emailTo: '', operationTypesLimit: 5, ...over }
}
const modulesBody = (tz: Record<string, unknown>) => ({ enabledModules: ALL, trazabilidadSettings: tz })

async function seedProdLike(extra: Record<string, unknown> = {}) {
  // Estado "como hoy": doc escrito por el código anterior (valores = lo permitido) y la copia en companies.
  const col = await tracerCompanyCollection()
  await col.insertOne({ companyId: 'c1', ...ALLOWED_PROD, allowedFeatures: { ...ALLOWED_PROD }, operationTypesLimit: 5, emailTo: 'bodega@empresa.co', updatedAt: '2026-12-01T00:00:00.000Z', ...extra })
  await (await core.getDb('turnos')).collection('companies').updateOne({ id: 'c1' }, { $set: { 'settings.trazabilidadSettings': { ...oldPanelBody(), emailTo: '' } } })
}
const tdoc = async () => (await (await tracerCompanyCollection()).findOne({ companyId: 'c1' })) as any

test('migración: un panel root viejo guarda sin cambios y NO pisa preferencias del admin ni su correo', { skip }, async () => {
  await seedProdLike({ pasteImage: false, adminPrefs: undefined })
  // el admin (sesión de Tracer) apaga una opción y cambia el correo desde Tracer
  const sess = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'admin', verified: true, uid: 'admin1' }
  assert.equal((await traz('/features', { method: 'PUT', sess, body: { companyId: 'c1', whatsappUnified: false, addProduct: false } })).status, 200)
  await (await tracerCompanyCollection()).updateOne({ companyId: 'c1' }, { $set: { emailTo: 'nuevo-admin@empresa.co' } })
  const before = await tdoc()
  assert.deepEqual(before.adminPrefs, { whatsappUnified: false, addProduct: false })

  // El root guarda "sin cambios" con el panel viejo (envía todas las claves y emailTo vacío como la copia)
  const r = await api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: modulesBody(oldPanelBody()) })
  assert.equal(r.status, 200)
  const body = await json(r)
  assert.equal(body.tracerSynced, true)
  const after = await tdoc()
  assert.equal(after.whatsappUnified, false)   // antes se reseteaba a true
  assert.equal(after.addProduct, false)
  assert.equal(after.pasteImage, false)
  assert.equal(after.emailTo, 'nuevo-admin@empresa.co') // antes el root lo borraba
  assert.deepEqual(after.adminPrefs, before.adminPrefs)
  // las claves nuevas no existían en el panel viejo: ni se conceden ni se revocan
  for (const k of ['locationsEnabled', 'watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation']) assert.equal(after.allowedFeatures[k], true, k)
  assert.equal(body.tracerState.effective.whatsappUnified, false)
  assert.equal(body.tracerState.allowed.whatsappUnified, true)
  assert.equal(body.tracerState.emailTo, 'nuevo-admin@empresa.co')
  // la copia del root conserva la decisión del root
  const copy = ((await (await core.getDb('turnos')).collection('companies').findOne({ id: 'c1' })) as any).settings.trazabilidadSettings
  assert.equal(copy.whatsappUnified, true)
  assert.equal('watermark' in copy, false)
})

test('migración: revocar y volver a conceder recupera la preferencia; el panel nuevo apaga watermark y locationsEnabled', { skip }, async () => {
  await seedProdLike()
  const sess = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'admin', verified: true, uid: 'admin1' }
  await traz('/features', { method: 'PUT', sess, body: { companyId: 'c1', pasteImage: false } })
  const send = (over: Record<string, unknown>) => api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: modulesBody({ ...oldPanelBody(), ...over }) })

  await send({ pasteImage: false })                          // el root revoca
  let d = await tdoc()
  assert.equal(d.allowedFeatures.pasteImage, false)
  assert.equal(d.pasteImage, false)
  assert.deepEqual(d.adminPrefs, { pasteImage: false })
  await send({ pasteImage: false, sendEmail: false })       // guarda otra cosa
  d = await tdoc()
  assert.equal(d.sendEmail, false)
  assert.equal(d.pasteImage, false)
  await send({ pasteImage: true, sendEmail: true })          // concede de nuevo
  d = await tdoc()
  assert.equal(d.allowedFeatures.pasteImage, true)
  assert.equal(d.pasteImage, false)                          // recupera la preferencia del admin
  assert.equal(d.sendEmail, true)                            // sin adminPrefs de sendEmail: true, como hoy

  // panel nuevo: apaga watermark y locationsEnabled
  const r = await send({ watermark: false, watermarkDate: false, locationsEnabled: false })
  const tr = (await json(r)).tracerState
  assert.equal(tr.allowed.watermark, false)
  assert.equal(tr.allowed.locationsEnabled, false)
  assert.equal(tr.allowed.watermarkTime, true) // las que no se enviaron no cambian
  d = await tdoc()
  assert.equal(d.allowedFeatures.watermarkLocation, true)
  // se registró en la auditoría como root-tracer
  const audit = await (await core.getDb('turnos')).collection('configAudit').find({ companyId: 'c1', area: 'root-tracer' }).toArray() as any[]
  assert.ok(audit.length >= 3)
  assert.ok(audit.every((a) => a.actorUserId === 'root'))
  assert.ok(audit.some((a) => a.changes.some((c: any) => c.key === 'allowed.pasteImage')))
  assert.ok(!JSON.stringify(audit).includes('bodega@empresa.co'))
})

test('migración: idempotente (repetir el mismo guardado del root no cambia nada) y segura sin documento previo', { skip }, async () => {
  await seedProdLike({ adminPrefs: { addProduct: false }, addProduct: false })
  const send = () => api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: modulesBody(oldPanelBody({ sendEmail: false })) })
  await send()
  const first = await tdoc()
  await send(); await send()
  const third = await tdoc()
  delete first.updatedAt; delete third.updatedAt
  assert.deepEqual(third, first)
  // empresa sin documento en company_settings (nunca configurada): el primer guardado lo crea como siempre
  const t2 = await api('/root/companies/c2/modules', { method: 'PATCH', tok: rootTok(), body: modulesBody(oldPanelBody({ emailTo: 'n@x.co' })) })
  assert.equal(t2.status, 200)
  const d2 = await (await tracerCompanyCollection()).findOne({ companyId: 'c2' }) as any
  assert.equal(d2.emailTo, 'n@x.co')
  assert.equal(d2.allowedFeatures.sendEmail, true)
  assert.equal(d2.sendEmail, true)
})

test('GET /root/companies agrega tracerState con UNA sola consulta $in a company_settings', { skip }, async () => {
  await seedProdLike({ pasteImage: false })
  const { Collection } = await import('mongodb')
  const proto = Collection.prototype as any
  const orig = proto.find
  const calls: unknown[] = []
  proto.find = function (this: any, filter: any, ...rest: unknown[]) {
    if (this.collectionName === 'company_settings') calls.push(filter)
    return orig.call(this, filter, ...rest)
  }
  let list: any[]
  try { list = await json(await api('/root/companies', { tok: rootTok() })) } finally { proto.find = orig }
  assert.equal(calls.length, 1)
  assert.deepEqual(Object.keys((calls[0] as any).companyId), ['$in'])
  const c1 = list.find((c) => c.id === 'c1')
  assert.equal(c1.tracerState.allowed.pasteImage, true)
  assert.equal(c1.tracerState.effective.pasteImage, false)
  assert.equal(c1.tracerState.emailTo, 'bodega@empresa.co')
  assert.equal(c1.tracerState.operationTypesLimit, 5)
  // sin documento: se informan los valores por defecto (el panel pinta lo mismo que aplica el backend)
  const c2 = list.find((c) => c.id === 'c2').tracerState
  assert.equal(c2.allowed.watermark, true); assert.equal(c2.allowed.sheetsEnabled, false); assert.equal(c2.effective.sheetsEnabled, false)
})

test('puente de Klock contra Mongo real: paridad con GET /trazabilidad/features, ocultar lo no permitido y preferencias', { skip }, async () => {
  await seedProdLike()
  // el root revoca activityLog y whatsappAudio (ya false) y deja el resto
  await api('/root/companies/c1/modules', { method: 'PATCH', tok: rootTok(), body: modulesBody(oldPanelBody({ activityLog: false })) })
  const view = await json(await api('/settings/tracer-features'))
  assert.equal(view.available, true)
  assert.equal('activityLog' in view.features, false)
  assert.equal('whatsappTrazabilidad' in view.features, false)
  assert.equal('locationsEnabled' in view.features, false)
  const sess = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'admin', verified: true, uid: 'admin1' }
  const legacy = await json(await traz('/features?companyId=c1', { sess }))
  for (const [k, v] of Object.entries(view.features)) assert.equal(legacy[k], v, `paridad ${k}`)
  assert.equal(view.operationTypesLimit, legacy.operationTypesLimit)

  const put = await api('/settings/tracer-features', { method: 'PUT', body: { features: { pasteImage: false, watermarkDate: false }, emailTo: 'a@b.co, c@d.co' } })
  assert.equal(put.status, 200)
  const nv = await json(put)
  assert.equal(nv.features.pasteImage, false)
  assert.equal(nv.emailTo, 'a@b.co, c@d.co')
  assert.equal(nv.lastChange.actorName, 'Ana Admin')
  const after = await json(await traz('/features?companyId=c1', { sess }))
  assert.equal(after.pasteImage, false)       // se refleja de inmediato en el GET de Tracer
  assert.equal(after.watermarkDate, false)
  assert.equal(after.allowed.pasteImage, true)
  const d = await tdoc()
  // activityLog quedó en adminPrefs al revocarlo el root (la elección que tenía la empresa)
  assert.deepEqual(d.adminPrefs, { activityLog: true, pasteImage: false, watermarkDate: false })
  assert.equal(d.emailTo, 'a@b.co, c@d.co')
  // lo revocado por el root jamás se escribe desde el puente
  const bad = await api('/settings/tracer-features', { method: 'PUT', body: { features: { activityLog: true } } })
  assert.equal(bad.status, 403)
  assert.equal((await json(bad)).code, 'FEATURE_NOT_ALLOWED')
  assert.equal((await tdoc()).activityLog, false)
  const audit = await (await core.getDb('turnos')).collection('configAudit').find({ area: 'tracer-features' }).toArray() as any[]
  assert.equal(audit.length, 1)
  assert.ok(!JSON.stringify(audit).includes('bodega@empresa.co'))
})

test('R6 contra Mongo: admin canjeado y sesión legacy escriben; operativo con uid no escribe', { skip }, async () => {
  await seedProdLike()
  const base_ = { sessionId: 's', companyId: 'c1', user: 'x', verified: true }
  const deny = await traz('/features', { method: 'PUT', sess: { ...base_, role: 'operativo', uid: 'op1' }, body: { companyId: 'c1', pasteImage: false } })
  assert.equal(deny.status, 403)
  assert.equal((await tdoc()).pasteImage, true)
  const legacy = await traz('/features', { method: 'PUT', sess: { sessionId: 's', companyId: 'c1', user: 'x', role: 'operativo' }, body: { companyId: 'c1', pasteImage: false } })
  assert.equal(legacy.status, 200)
  assert.equal((await tdoc()).pasteImage, false)
  const adm = await traz('/features', { method: 'PUT', sess: { ...base_, role: 'admin', uid: 'admin1' }, body: { companyId: 'c1', pasteImage: true } })
  assert.equal(adm.status, 200)
  assert.equal((await tdoc()).pasteImage, true)
})
