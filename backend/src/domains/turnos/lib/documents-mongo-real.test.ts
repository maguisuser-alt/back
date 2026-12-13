/**
 * Catálogo del cargo vs panel root, claves dataImport/dataExport y auditoría de send-file contra un Mongo real.
 * Se SALTA sin MONGODB_TEST_URI. Usa bases propias que se eliminan al terminar.
 */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'

const URI = process.env.MONGODB_TEST_URI
const skip = !URI ? 'sin MONGODB_TEST_URI' : false
const SUFFIX = `${process.pid}_${Date.now()}`
const DB_T = `klock_doc_turnos_${SUFFIX}`
const DB_Z = `klock_doc_traz_${SUFFIX}`

let core: typeof import('../../../core/mongo.ts')
let signToken: typeof import('./auth.ts').signToken
let server: Server
let base = ''
let settingsCol: () => Promise<any>

before(async () => {
  if (skip) return
  process.env.JWT_SECRET = 'jwt-docs-real'
  process.env.MONGODB_URI = URI!
  process.env.MONGODB_DB_TURNOS = DB_T
  process.env.MONGODB_DB_TRAZABILIDAD = DB_Z
  core = await import('../../../core/mongo.ts')
  ;({ signToken } = await import('./auth.ts'))
  const { rootRouter } = await import('../routes/root.ts')
  const { settingsRouter } = await import('../../trazabilidad/routes/settings.ts')
  const { sheetsRouter } = await import('../../trazabilidad/routes/sheets.ts')
  const { connectToMongo } = await import('../../trazabilidad/lib/mongodb.ts')
  await connectToMongo()
  settingsCol = async () => (await core.getDb('trazabilidad')).collection('company_settings')
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.use('/turnos/api/root', rootRouter)
  const sess = (req: express.Request, _res: express.Response, next: express.NextFunction) => { const s = req.header('x-sess'); if (s) req.session = JSON.parse(s); next() }
  app.use('/traz/api/settings', sess, settingsRouter)
  app.use('/traz/api/sheets', sess, sheetsRouter)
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

const rootTok = () => signToken({ userId: 'root', companyId: 'root', role: 'root' } as never)
const root = (path: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}/turnos/api/root${path}`, { method: init.method ?? 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${rootTok()}` }, body: init.body === undefined ? undefined : JSON.stringify(init.body) })
const traz = (path: string, sess: object, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}/traz/api${path}`, { method: init.method ?? 'GET', headers: { 'content-type': 'application/json', 'x-sess': JSON.stringify(sess) }, body: init.body === undefined ? undefined : JSON.stringify(init.body) })
const json = async (r: Response) => (await r.json()) as any
const admin = { sessionId: 's', companyId: 'c1', user: 'Ana', role: 'admin', verified: true, uid: 'a1' }
const oper = { sessionId: 's', companyId: 'c1', user: 'Olga', role: 'operativo', verified: true }

const OLD_PANEL = {
  sheetsEnabled: true, activityLog: true, sendEmail: false, whatsappTrazabilidad: false, whatsappUnified: true, whatsappAudio: false,
  whatsappCatalog: false, whatsappDocument: true, markerEditor: true, registrarActividad: true, scannerEnabled: true, addProduct: true,
  selectImage: true, pasteImage: true, emailTo: '', operationTypesLimit: 0,
}
const patchModules = (id: string, tz: Record<string, unknown>, enabledModules: string[] = ['trazabilidad']) =>
  root(`/companies/${id}/modules`, { method: 'PATCH', body: { enabledModules, trazabilidadSettings: tz } })

beforeEach(async () => {
  if (skip) return
  const db = await core.getDb('turnos')
  await Promise.all(['companies', 'users', 'configAudit'].map((c) => db.collection(c).deleteMany({})))
  await (await settingsCol()).deleteMany({})
  await db.collection('companies').insertMany([
    { id: 'c1', nombre: 'Logística', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '', enabledModules: ['trazabilidad', 'informes'], settings: {} },
    { id: 'c2', nombre: 'Sin módulos guardados', nit: '2', correo: 'o@b.co', tipo: 'empresa', activa: true, createdAt: '' },
  ] as never)
})

test('GET /root/companies: tracerState siempre (también sin documento), módulos efectivos y asignables', { skip }, async () => {
  const list = await json(await root('/companies'))
  const c1 = list.find((c: any) => c.id === 'c1'); const c2 = list.find((c: any) => c.id === 'c2')
  for (const c of [c1, c2]) {
    assert.ok(c.tracerState, c.id)
    assert.equal(c.tracerState.allowed.watermark, true); assert.equal(c.tracerState.allowed.sheetsEnabled, false)
    assert.equal(c.tracerState.allowed.dataImport, false); assert.equal(c.tracerState.effective.dataExport, false)
  }
  assert.deepEqual(c1.effectiveEnabledModules, ['trazabilidad', 'informes'])
  assert.equal(c2.enabledModules, undefined)
  assert.ok(c2.effectiveEnabledModules.includes('dashboard') && c2.effectiveEnabledModules.includes('turnos-fijos'))
  // c1 solo tiene encendidos trazabilidad e informes: de los controlados, solo esos más los base
  assert.ok(c1.assignableModules.includes('trazabilidad') && c1.assignableModules.includes('informes'))
  assert.ok(!c1.assignableModules.includes('facturacion') && !c1.assignableModules.includes('turnos-fijos'))
  assert.ok(c1.assignableModules.includes('dashboard') && c1.assignableModules.includes('configuracion'))
  assert.ok(c1.baseModules.includes('dashboard') && !c1.baseModules.includes('informes'))
  assert.ok(c1.controlledModules.includes('turnos-fijos'))
  // el campo original sigue igual
  assert.deepEqual(c1.enabledModules, ['trazabilidad', 'informes'])
})

test('PATCH root: devuelve tracerState al guardar; panel viejo (sin dataImport/dataExport) y herencia de sheetsEnabled', { skip }, async () => {
  const r = await patchModules('c1', OLD_PANEL)
  const j = await json(r)
  assert.equal(r.status, 200); assert.equal(j.tracerSynced, true)
  assert.equal(j.tracerState.allowed.sheetsEnabled, true)
  assert.equal(j.tracerState.allowed.dataImport, true); assert.equal(j.tracerState.effective.dataExport, true)
  assert.equal(j.tracerState.allowed.dataWhatsapp, true); assert.equal(j.tracerState.effective.dataWhatsapp, true)
  // el panel viejo apaga Sheets: los dos hijos lo siguen (no quedaron congelados)
  const j2 = await json(await patchModules('c1', { ...OLD_PANEL, sheetsEnabled: false }))
  assert.equal(j2.tracerState.allowed.dataWhatsapp, false); assert.equal(j2.tracerState.allowed.dataImport, false); assert.equal(j2.tracerState.effective.dataExport, false)
  const stored = await (await settingsCol()).findOne({ companyId: 'c1' })
  assert.ok(!('dataImport' in stored.allowedFeatures))
  // panel nuevo: valores propios
  const j3 = await json(await patchModules('c1', { ...OLD_PANEL, sheetsEnabled: true, dataImport: true, dataExport: false }))
  assert.equal(j3.tracerState.allowed.dataImport, true); assert.equal(j3.tracerState.effective.dataImport, true)
  assert.equal(j3.tracerState.allowed.dataExport, false); assert.equal(j3.tracerState.effective.dataExport, false)
  // repetir es idempotente
  const j4 = await json(await patchModules('c1', { ...OLD_PANEL, sheetsEnabled: true, dataImport: true, dataExport: false }))
  assert.deepEqual(j4.tracerState, j3.tracerState)
})

test('PATCH root sin ajustes de trazabilidad: no inventa tracerSynced', { skip }, async () => {
  const j = await json(await root('/companies/c1/modules', { method: 'PATCH', body: { enabledModules: ['trazabilidad'] } }))
  assert.equal(j.tracerSynced, undefined); assert.equal('tracerState' in j, false)
})

test('empresa existente (sheetsEnabled sin claves nuevas): settings/features muestra dataImport/dataExport heredados', { skip }, async () => {
  await (await settingsCol()).insertOne({ companyId: 'c1', allowedFeatures: { sheetsEnabled: true, whatsappUnified: true, whatsappDocument: true }, sheetsEnabled: true, whatsappUnified: true, whatsappDocument: true })
  const f = await json(await traz('/settings/features?companyId=c1', oper))
  assert.equal(f.sheetsEnabled, true); assert.equal(f.dataImport, true); assert.equal(f.dataExport, true); assert.equal(f.dataWhatsapp, true)
  assert.equal(f.watermark, true) // default-on intacto
})

test('settings/features: hijos con padre apagado salen apagados (marca de agua)', { skip }, async () => {
  await (await settingsCol()).insertOne({ companyId: 'c1', allowedFeatures: { watermark: true, watermarkDate: true }, watermark: false })
  const f = await json(await traz('/settings/features?companyId=c1', admin))
  assert.equal(f.watermark, false); assert.equal(f.watermarkDate, false); assert.equal(f.watermarkTime, false)
})

const csv = (n = 3) => ({ fileName: 'a.csv', mimeType: 'text/csv', base64: Buffer.from(['a,b', ...Array.from({ length: n }, (_, i) => `${i},x`)].join('\n')).toString('base64') })

test('/sheets: sin DATA → 403 FEATURE_DISABLED en preview/import/crear/editar/borrar; las lecturas siguen abiertas', { skip }, async () => {
  await (await settingsCol()).insertOne({ companyId: 'c1', allowedFeatures: {}, })
  const calls: Array<[string, string, object?]> = [
    ['POST', '/sheets/preview', csv()], ['POST', '/sheets/import', { companyId: 'c1', ...csv() }], ['POST', '/sheets', { companyId: 'c1', ...csv() }],
    ['PUT', '/sheets/x/rows', { companyId: 'c1', rows: [] }], ['POST', '/sheets/x/append', { companyId: 'c1', rows: [] }], ['DELETE', '/sheets/x', { companyId: 'c1' }],
  ]
  for (const [method, path, body] of calls) {
    const r = await traz(path, admin, { method, body })
    assert.equal(r.status, 403, `${method} ${path}`)
    const j = await json(r)
    assert.equal(j.code, 'FEATURE_DISABLED'); assert.equal(j.details.feature, 'dataImport'); assert.ok(j.message)
  }
  assert.equal((await traz('/sheets?companyId=c1', admin)).status, 200)
  assert.equal((await traz('/sheets/x/lookup?companyId=c1&code=1', admin)).status, 404)
})

test('/sheets: empresa existente con Sheets encendido funciona sin cambios; apagar dataImport solo bloquea la subida', { skip }, async () => {
  await (await settingsCol()).insertOne({ companyId: 'c1', allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true })
  const p = await traz('/sheets/preview', oper, { method: 'POST', body: csv() })
  assert.equal(p.status, 200); assert.deepEqual((await json(p)).headers, ['a', 'b'])
  const imp = await traz('/sheets/import', oper, { method: 'POST', body: { companyId: 'c1', ...csv() } })
  assert.equal(imp.status, 200)
  const sheetId = (await json(imp)).sheet.id
  // el root permite sheets pero la empresa apaga dataImport propio
  await (await settingsCol()).updateOne({ companyId: 'c1' }, { $set: { dataImport: false } })
  assert.equal((await traz('/sheets/preview', oper, { method: 'POST', body: csv() })).status, 403)
  assert.equal((await traz(`/sheets/${sheetId}?companyId=c1`, oper)).status, 200)
})

test('/sheets: otra empresa con DATA apagada no afecta a la que la tiene (la empresa sale de la sesión)', { skip }, async () => {
  await (await settingsCol()).insertMany([
    { companyId: 'c1', allowedFeatures: {} },
    { companyId: 'c2', allowedFeatures: { sheetsEnabled: true }, sheetsEnabled: true },
  ])
  assert.equal((await traz('/sheets/preview', { ...oper, companyId: 'c2' }, { method: 'POST', body: csv() })).status, 200)
  // aunque el body diga c2, manda la empresa de la sesión (c1, sin DATA)
  assert.equal((await traz('/sheets/preview', oper, { method: 'POST', body: { companyId: 'c2', ...csv() } })).status, 403)
})

test('auditoría de send-file en Mongo: 10 por hora por usuario, índices TTL y sin contenido', { skip }, async () => {
  const { createMongoSendAuditStore, FILE_AUDIT_COLLECTION } = await import('../../trazabilidad/lib/send-file-store.ts')
  const { reserveSend } = await import('../../trazabilidad/lib/send-file.ts')
  const { getDb } = await import('../../trazabilidad/lib/mongodb.ts')
  const store = createMongoSendAuditStore(() => getDb())
  const e = { companyId: 'c1', userId: 'u1', userName: 'Ana', role: 'operativo', to: '•••233', fileName: 'a.xlsx', mimetype: 'x', size: 10 }
  const now = new Date()
  // dos servidores a la vez: 12 reservas en paralelo → exactamente 10 válidas
  const rs = await Promise.all(Array.from({ length: 12 }, () => reserveSend(store, { ...e, userId: 'carrera' }, now)))
  assert.ok(rs.filter((r) => r.ok).length <= 10) // en carrera puede rechazar de más, nunca permitir de más
  for (let i = 0; i < 10; i++) assert.equal((await reserveSend(store, e, new Date(now.getTime() + i))).ok, true)
  const again = await reserveSend(store, e, new Date(now.getTime() + 1000))
  assert.equal(again.ok, false)
  assert.equal((await reserveSend(store, { ...e, userId: 'u2' }, now)).ok, true)
  const col = (await getDb()).collection(FILE_AUDIT_COLLECTION)
  const idx = await col.indexes()
  assert.ok(idx.some((i: any) => i.expireAfterSeconds === 180 * 24 * 3600))
  assert.ok(idx.some((i: any) => Object.keys(i.key).join('+') === 'companyId+userId+at'))
  const doc = await col.findOne({ userId: 'u1' }) as any
  assert.ok(doc.at instanceof Date && !('base64' in doc) && doc.to === '•••233')
  await col.deleteMany({})
})
