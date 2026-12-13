/** Rutas de /settings (ADR 0008–0013) con almacén y puente de trazabilidad en memoria (sin Mongo). */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import express from 'express'
import type { Company, CompanyBranding, CompanyLogoDoc, ConfigAuditDoc } from '../types.js'
import type { FeatureView } from '../../trazabilidad/lib/tracer-features-admin.ts'

process.env.JWT_SECRET = 'jwt-de-prueba-config'
delete process.env.MONGODB_URI
const { createSettingsRouter } = await import('./settings.ts')
const { signToken } = await import('../lib/auth.ts')
const { buildFeatureView } = await import('../../trazabilidad/lib/tracer-features-admin.ts')
const { planFeaturesUpdate } = await import('../../trazabilidad/lib/features-update.ts')

const ALL = ['dashboard', 'biometria-facial', 'geolocalizacion', 'horas-extras-recargos', 'facturacion', 'teletrabajo', 'trazabilidad'] as const

const baseCompany = (over: Partial<Company> = {}): Company => ({
  id: 'c1', nombre: 'Logística', nit: '1', correo: 'a@b.co', tipo: 'empresa', activa: true, createdAt: '',
  enabledModules: [...ALL] as never,
  settings: { requireBiometric: true, requirePhoto: true, requireLocationValidation: true, allowAutoCloseMinutes: 30, defaultConfirmHoursLimit: 4, timezone: 'America/Bogota', recargoNocturno: 35, permitirPermutaTurnos: false } as never,
  ...over,
})

let companies: Record<string, Company>
let logos: Record<string, CompanyLogoDoc>
let audits: ConfigAuditDoc[]
let patchCalls: Array<Record<string, unknown>>
let failAudit = false
let tracerDoc: Record<string, unknown> | null
let tracerWrites: number

const users: Record<string, { id: string; companyId: string; nombreCompleto: string }> = {
  admin1: { id: 'admin1', companyId: 'c1', nombreCompleto: 'Ana Admin' },
  admin2: { id: 'admin2', companyId: 'c2', nombreCompleto: 'Beto Admin' },
  sup1: { id: 'sup1', companyId: 'c1', nombreCompleto: 'Sam' },
}

function applyUpdate(c: Company, update: any): Company {
  const next: any = structuredClone(c)
  for (const [k, v] of Object.entries(update.$set ?? {})) { const [, key] = k.split('.'); next.settings[key] = v }
  for (const k of Object.keys(update.$unset ?? {})) { const [, key] = k.split('.'); delete next.settings[key] }
  return next
}

const store = {
  getUser: async (id: string) => users[id] ?? null,
  getCompany: async (id: string) => (companies[id] ? structuredClone(companies[id]) : null),
  patchSettings: async (id: string, update: any) => {
    patchCalls.push(update)
    if (!companies[id]) return null
    companies[id] = applyUpdate(companies[id], update)
    return structuredClone(companies[id])
  },
  casBranding: async (id: string, expected: number, next: CompanyBranding) => {
    const c = companies[id]
    if (!c || (c.branding?.version ?? 0) !== expected) return false
    c.branding = next
    return true
  },
  getLogo: async (id: string) => logos[id] ?? null,
  putLogo: async (d: CompanyLogoDoc) => { logos[d.companyId] = d },
  deleteLogo: async (id: string) => { delete logos[id] },
  insertAudit: async (d: ConfigAuditDoc) => { if (failAudit) throw new Error('mongo caído'); audits.push(d) },
  listAudit: async (c: string, area: string | undefined, limit: number) =>
    audits.filter((a) => a.companyId === c && (!area || a.area === area)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit),
  lastAudit: async (c: string, areas?: string[]) =>
    audits.filter((a) => a.companyId === c && (!areas || areas.includes(a.area))).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null,
}

// Puente de trazabilidad en memoria que usa las MISMAS funciones puras que producción.
const tracer = {
  readView: async (): Promise<FeatureView> => buildFeatureView(tracerDoc),
  apply: async (companyId: string, patch: Record<string, boolean>, emailTo?: string) => {
    tracerWrites++
    let doc = tracerDoc
    if (Object.keys(patch).length) {
      const plan = planFeaturesUpdate(doc, { companyId, ...patch }, false, '2026-12-13T00:00:00.000Z')
      doc = { ...(doc ?? {}) }
      for (const [k, v] of Object.entries(plan.$set)) {
        if (k.startsWith('adminPrefs.')) doc.adminPrefs = { ...((doc.adminPrefs as object) ?? {}), [k.slice(11)]: v }
        else doc[k] = v
      }
    }
    if (emailTo !== undefined) doc = { ...(doc ?? {}), emailTo }
    tracerDoc = doc
  },
}

let server: Server
let base = ''
before(async () => {
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.use('/settings', createSettingsRouter(store as never, tracer as never))
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
after(async () => { await new Promise((r) => server.close(r)) })
beforeEach(() => {
  companies = { c1: baseCompany(), c2: baseCompany({ id: 'c2', nombre: 'Otra' }) }
  logos = {}; audits = []; patchCalls = []; failAudit = false; tracerWrites = 0
  tracerDoc = {
    companyId: 'c1',
    allowedFeatures: { sendEmail: true, whatsappUnified: true, addProduct: true, pasteImage: true, locationsEnabled: true, whatsappTrazabilidad: true, watermark: true, watermarkDate: true, watermarkTime: true, watermarkLocation: false },
    sendEmail: true, whatsappUnified: false, emailTo: 'bodega@empresa.co', pasteImage: false, operationTypesLimit: 5,
  }
})

const tokenOf = (userId: string, role: string, companyId: string) => signToken({ userId, companyId, role } as never)
const call = (path: string, init: { method?: string; as?: 'admin1' | 'admin2' | 'sup1' | 'none'; body?: unknown; raw?: string } = {}) => {
  const who = init.as ?? 'admin1'
  const role = who === 'sup1' ? 'supervisor' : 'admin'
  return fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(who === 'none' ? {} : { authorization: `Bearer ${tokenOf(who, role, users[who].companyId)}` }),
    },
    body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
  })
}
const json = async (r: Response) => (await r.json()) as any

// ── GET / PATCH /settings ─────────────────────────────────────────────────────
test('GET /settings devuelve la forma de siempre más lastChange (null sin historial)', async () => {
  const r = await call('/settings')
  assert.equal(r.status, 200)
  const b = await json(r)
  assert.equal(b.tipo, 'empresa')
  assert.deepEqual(b.enabledModules, [...ALL])
  assert.equal(b.settings.timezone, 'America/Bogota')
  assert.equal(b.lastChange, null)
})

test('PATCH con el cuerpo exacto de TurnSwapPanel: 200, forma de siempre y escritura solo de settings.permitirPermutaTurnos', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { settings: { permitirPermutaTurnos: true } } })
  assert.equal(r.status, 200)
  const b = await json(r)
  assert.equal(b.message, 'Configuración actualizada correctamente.')
  assert.equal(b.tipo, 'empresa')
  assert.deepEqual(b.enabledModules, [...ALL])
  assert.equal(b.settings.permitirPermutaTurnos, true)
  assert.equal(b.settings.recargoNocturno, 35) // el resto intacto
  assert.equal(b.ignoredKeys, undefined)
  assert.deepEqual(patchCalls, [{ $set: { 'settings.permitirPermutaTurnos': true } }])
  // solo rutas settings.*: nunca enabledModules ni el documento entero
  for (const key of Object.keys(patchCalls[0].$set as object)) assert.ok(key.startsWith('settings.'))
  // auditoría y lastChange
  assert.equal(audits.length, 1)
  assert.equal(audits[0].area, 'settings')
  assert.equal(audits[0].actorUserId, 'admin1')
  assert.equal(audits[0].actorName, 'Ana Admin')
  assert.deepEqual(audits[0].changes, [{ key: 'permitirPermutaTurnos', before: false, after: true }])
  assert.equal(b.lastChange.actorName, 'Ana Admin')
  assert.equal(b.lastChange.area, 'settings')
})

test('PATCH sin cambios reales: 200, sin escritura ni auditoría', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { settings: { recargoNocturno: 35 } } })
  assert.equal(r.status, 200)
  assert.equal(patchCalls.length, 0)
  assert.equal(audits.length, 0)
  assert.equal((await call('/settings', { method: 'PATCH', body: {} })).status, 200)
  assert.equal((await call('/settings', { method: 'PATCH' })).status, 200)
})

test('PATCH repetido es idempotente: el segundo no escribe ni audita de nuevo', async () => {
  const body = { settings: { recargoNocturno: 40, timezone: 'America/Lima' } }
  assert.equal((await call('/settings', { method: 'PATCH', body })).status, 200)
  assert.equal((await call('/settings', { method: 'PATCH', body })).status, 200)
  assert.equal(patchCalls.length, 1)
  assert.equal(audits.length, 1)
})

test('PATCH: enabledModules distinto 403 ROOT_ONLY_FIELD sin escribir; igual se ignora', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { enabledModules: ['dashboard'], settings: { permitirPermutaTurnos: true } } })
  assert.equal(r.status, 403)
  assert.equal((await json(r)).code, 'ROOT_ONLY_FIELD')
  assert.equal(patchCalls.length, 0)
  assert.deepEqual(companies.c1.enabledModules, [...ALL])
  const ok = await call('/settings', { method: 'PATCH', body: { enabledModules: [...ALL], settings: { permitirPermutaTurnos: true } } })
  assert.equal(ok.status, 200)
})

test('PATCH: fuera de rango 400 INVALID_SETTING con mensaje en español y sin escribir nada', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { settings: { permitirPermutaTurnos: true, recargoNocturno: 999 } } })
  assert.equal(r.status, 400)
  const b = await json(r)
  assert.equal(b.code, 'INVALID_SETTING')
  assert.equal(b.message, 'El valor de «Recargo nocturno» debe estar entre 0 y 300.')
  assert.equal(b.details.key, 'recargoNocturno')
  assert.equal(patchCalls.length, 0)
  assert.equal(companies.c1.settings.permitirPermutaTurnos, false)
})

test('PATCH: módulo apagado 403 SETTING_NOT_AVAILABLE; claves reservadas y desconocidas en ignoredKeys', async () => {
  companies.c1.enabledModules = ['dashboard'] as never
  const r = await call('/settings', { method: 'PATCH', body: { settings: { recargoNocturno: 10 } } })
  assert.equal(r.status, 403)
  const b = await json(r)
  assert.equal(b.code, 'SETTING_NOT_AVAILABLE')
  assert.deepEqual(b.details, { key: 'recargoNocturno', module: 'horas-extras-recargos', tipo: 'empresa' })
  companies.c1.enabledModules = [...ALL] as never
  const ig = await call('/settings', { method: 'PATCH', body: { settings: { trazabilidadSettings: { sendEmail: true }, branding: {}, x: 1, requirePhoto: false } } })
  assert.equal(ig.status, 200)
  const ib = await json(ig)
  assert.deepEqual(ib.ignoredKeys.sort(), ['branding', 'trazabilidadSettings', 'x'])
  assert.equal(companies.c1.settings.requirePhoto, false)
  assert.equal((companies.c1.settings as any).trazabilidadSettings, undefined)
})

test('empresa sin enabledModules (documento viejo) usa los módulos por defecto del tipo', async () => {
  delete (companies.c1 as any).enabledModules
  const r = await call('/settings', { method: 'PATCH', body: { settings: { permitirPermutaTurnos: true } } })
  assert.equal(r.status, 200)
})

test('PATCH: null borra el valor (opcional) y es 400 en obligatorios', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { settings: { recargoNocturno: null } } })
  assert.equal(r.status, 200)
  assert.deepEqual(patchCalls[0], { $unset: { 'settings.recargoNocturno': '' } })
  assert.equal((await json(r)).settings.recargoNocturno, undefined)
  assert.equal((await call('/settings', { method: 'PATCH', body: { settings: { requirePhoto: null } } })).status, 400)
})

test('PATCH con JSON inválido o cuerpo no objeto: 400 INVALID_BODY', async () => {
  const r = await call('/settings', { method: 'PATCH', body: { settings: 'x' } })
  assert.equal(r.status, 400)
  assert.equal((await json(r)).code, 'INVALID_BODY')
})

test('permisos: sin token 401, supervisor 403, y cada admin solo toca su empresa', async () => {
  assert.equal((await call('/settings', { as: 'none' })).status, 401)
  assert.equal((await call('/settings', { as: 'sup1' })).status, 403)
  assert.equal((await call('/settings', { as: 'sup1', method: 'PATCH', body: { settings: { requirePhoto: false } } })).status, 403)
  assert.equal((await call('/settings/branding', { as: 'sup1', method: 'PUT', body: { primaryColor: '#000000', expectedVersion: 0 } })).status, 403)
  assert.equal((await call('/settings/tracer-features', { as: 'sup1' })).status, 403)
  // un companyId en el cuerpo se ignora: el admin2 cambia SU empresa
  const r = await call('/settings', { as: 'admin2', method: 'PATCH', body: { companyId: 'c1', settings: { requirePhoto: false } } })
  assert.equal(r.status, 200)
  assert.equal(companies.c1.settings.requirePhoto, true)
  assert.equal(companies.c2.settings.requirePhoto, false)
  assert.equal(audits[0].companyId, 'c2')
})

test('si la auditoría falla, el PATCH igualmente responde 200 (buen esfuerzo)', async () => {
  failAudit = true
  const r = await call('/settings', { method: 'PATCH', body: { settings: { permitirPermutaTurnos: true } } })
  assert.equal(r.status, 200)
  assert.equal(companies.c1.settings.permitirPermutaTurnos, true)
})

test('empresa inexistente: 404 COMPANY_NOT_FOUND', async () => {
  delete companies.c1
  const r = await call('/settings')
  assert.equal(r.status, 404)
  assert.equal((await json(r)).code, 'COMPANY_NOT_FOUND')
})

// ── audit ─────────────────────────────────────────────────────────────────────
test('GET /settings/audit: orden descendente, filtro por área y tope de 50', async () => {
  for (let i = 0; i < 60; i++) {
    audits.push({ id: `a${i}`, companyId: 'c1', area: i % 2 ? 'branding' : 'settings', actorUserId: 'admin1', actorName: 'Ana', changes: [{ key: 'k', before: 1, after: 2 }], at: new Date(1_700_000_000_000 + i * 1000).toISOString() })
  }
  audits.push({ id: 'otra', companyId: 'c2', area: 'settings', actorUserId: 'x', changes: [], at: '2030-01-01T00:00:00.000Z' })
  const def = await json(await call('/settings/audit'))
  assert.equal(def.items.length, 20)
  assert.ok(def.items[0].at > def.items[1].at)
  assert.deepEqual(Object.keys(def.items[0]).sort(), ['actorName', 'area', 'at', 'changes'])
  assert.equal((await json(await call('/settings/audit?limit=500'))).items.length, 50)
  const br = await json(await call('/settings/audit?area=branding&limit=5'))
  assert.equal(br.items.length, 5)
  assert.ok(br.items.every((i: any) => i.area === 'branding'))
  assert.equal((await call('/settings/audit?area=otra')).status, 400)
  // nunca ve la auditoría de otra empresa
  assert.ok(def.items.every((i: any) => i.at < '2030'))
})

// ── branding ──────────────────────────────────────────────────────────────────
test('PUT /settings/branding: guarda en mayúsculas, sube la versión y audita', async () => {
  const r = await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#0e7c66', expectedVersion: 0 } })
  assert.equal(r.status, 200)
  const v = await json(r)
  assert.equal(v.companyId, 'c1')
  assert.equal(v.primaryColor, '#0E7C66')
  assert.equal(v.version, 1)
  assert.equal(v.logo, null)
  assert.ok(v.updatedAt)
  assert.equal(companies.c1.branding?.updatedByUserId, 'admin1')
  assert.deepEqual(audits[0].changes, [{ key: 'primaryColor', before: null, after: '#0E7C66' }])
  assert.equal(audits[0].area, 'branding')
})

test('PUT /settings/branding: color inválido 400, versión desfasada 409 con current, restablecer con null', async () => {
  for (const bad of ['rojo', '#12', '#GGGGGG', '0E7C66', '#0E7C666', 5, undefined]) {
    const r = await call('/settings/branding', { method: 'PUT', body: { primaryColor: bad, expectedVersion: 0 } })
    assert.equal(r.status, 400, String(bad))
    assert.ok(['INVALID_COLOR', 'INVALID_BODY'].includes((await json(r)).code))
  }
  assert.equal((await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#000000' } })).status, 400) // falta expectedVersion
  assert.equal((await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#000000', expectedVersion: -1 } })).status, 400)
  await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#0E7C66', expectedVersion: 0 } })
  const c = await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#111111', expectedVersion: 0 } })
  assert.equal(c.status, 409)
  const cb = await json(c)
  assert.equal(cb.code, 'VERSION_CONFLICT')
  assert.equal(cb.message, 'Otra persona cambió la apariencia. Recargamos los valores actuales.')
  assert.equal(cb.details.current.primaryColor, '#0E7C66')
  assert.equal(cb.details.current.version, 1)
  const reset = await call('/settings/branding', { method: 'PUT', body: { primaryColor: null, expectedVersion: 1 } })
  assert.equal(reset.status, 200)
  const rv = await json(reset)
  assert.equal(rv.primaryColor, null)
  assert.equal(rv.version, 2)
  assert.equal('primaryColor' in (companies.c1.branding as object), false) // sin undefined/null guardado
  // mismo color y misma versión: no hay nada que escribir
  const same = await call('/settings/branding', { method: 'PUT', body: { primaryColor: null, expectedVersion: 2 } })
  assert.equal((await json(same)).version, 2)
  assert.equal(audits.length, 2)
})

const png = (w = 4, h = 4, extra = Buffer.alloc(0)) => {
  const crc = Buffer.alloc(4)
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type, 'latin1'), data, crc]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([1, 2, 3])), chunk('IEND', Buffer.alloc(0)), extra])
}
const dataUrl = (mime: string, buf: Buffer) => `data:${mime};base64,${buf.toString('base64')}`

test('logo: PNG válido se guarda y aparece en la vista; DELETE lo quita (idempotente)', async () => {
  const r = await call('/settings/branding/logo', { method: 'PUT', body: { dataUrl: dataUrl('image/png', png(300, 100)), expectedVersion: 0 } })
  assert.equal(r.status, 200)
  const v = await json(r)
  assert.equal(v.version, 1)
  assert.equal(v.logo.version, 1)
  assert.equal(v.logo.width, 300)
  assert.equal(v.logo.height, 100)
  assert.match(v.logo.dataUrl, /^data:image\/png;base64,/)
  assert.equal(logos.c1.version, 1)
  assert.equal(companies.c1.branding?.logoVersion, 1)
  // el color elegido después conserva el logo
  const c = await json(await call('/settings/branding', { method: 'PUT', body: { primaryColor: '#0E7C66', expectedVersion: 1 } }))
  assert.equal(c.logo.version, 1)
  const del = await call('/settings/branding/logo?expectedVersion=2', { method: 'DELETE' })
  assert.equal(del.status, 200)
  assert.equal((await json(del)).logo, null)
  assert.equal(logos.c1, undefined)
  assert.equal('logoVersion' in (companies.c1.branding as object), false)
  const again = await call('/settings/branding/logo?expectedVersion=3', { method: 'DELETE' })
  assert.equal(again.status, 200)
  assert.deepEqual(audits.filter((a) => a.area === 'logo').map((a) => a.changes[0].after), [1, 0])
  assert.ok(audits.every((a) => !JSON.stringify(a).includes('base64'))) // la auditoría no guarda los bytes
})

test('logo: SVG, GIF y polyglot 415; demasiado grande 413; dimensiones o bytes rotos 400; conflicto 409', async () => {
  const put = (url: unknown, expectedVersion = 0) => call('/settings/branding/logo', { method: 'PUT', body: { dataUrl: url, expectedVersion } })
  const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')}`
  assert.equal((await put(svg)).status, 415)
  assert.equal((await json(await put(svg))).code, 'UNSUPPORTED_IMAGE')
  assert.equal((await put(dataUrl('image/gif', Buffer.from('GIF89a....')))).status, 415)
  // SVG disfrazado de PNG
  assert.equal((await put(dataUrl('image/png', Buffer.from('<svg onload=alert(1)></svg>')))).status, 415)
  // PNG con datos añadidos al final (polyglot) y tipo declarado distinto de los bytes
  assert.equal((await put(dataUrl('image/png', png(4, 4, Buffer.from('<script>x</script>'))))).status, 400)
  assert.equal((await put(dataUrl('image/jpeg', png()))).status, 400)
  // tamaño: 97 KB
  const big = png(4, 4, Buffer.alloc(97 * 1024))
  const rb = await put(dataUrl('image/png', big))
  assert.equal(rb.status, 413)
  assert.equal((await json(rb)).code, 'IMAGE_TOO_LARGE')
  // dimensiones: 1025
  assert.equal((await json(await put(dataUrl('image/png', png(1025, 10))))).code, 'INVALID_IMAGE')
  assert.equal((await json(await put(dataUrl('image/png', png(0, 10))))).code, 'INVALID_IMAGE')
  for (const junk of ['hola', 123, null, 'data:image/png;base64,@@@', 'data:image/png;base64,']) assert.equal((await put(junk)).status, 400, String(junk))
  assert.equal((await call('/settings/branding/logo', { method: 'PUT', body: { dataUrl: dataUrl('image/png', png()) } })).status, 400) // sin expectedVersion
  assert.equal(Object.keys(logos).length, 0)
  assert.equal(companies.c1.branding, undefined) // nada de lo rechazado dejó rastro
  await put(dataUrl('image/png', png()))
  assert.equal((await put(dataUrl('image/png', png()), 0)).status, 409)
})

test('logo JPEG válido', async () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20, 0x00, 0x40, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9])
  const r = await call('/settings/branding/logo', { method: 'PUT', body: { dataUrl: dataUrl('image/jpeg', jpg), expectedVersion: 0 } })
  assert.equal(r.status, 200)
  const v = await json(r)
  assert.equal(v.logo.width, 64)
  assert.equal(v.logo.height, 32)
  assert.match(v.logo.dataUrl, /^data:image\/jpeg;base64,/)
})

// ── puente de trazabilidad ───────────────────────────────────────────────────
test('GET /settings/tracer-features: solo las claves permitidas por el root, con valor efectivo', async () => {
  const r = await call('/settings/tracer-features')
  assert.equal(r.status, 200)
  const v = await json(r)
  assert.equal(v.available, true)
  // permitidas: sendEmail, whatsappUnified, addProduct, pasteImage, watermark*, (scannerEnabled default-on...)
  assert.equal(v.features.sendEmail, true)
  assert.equal(v.features.whatsappUnified, false) // permitida pero apagada por la empresa
  assert.equal(v.features.pasteImage, false)
  assert.equal(v.features.addProduct, true)
  assert.equal('watermarkLocation' in v.features, false) // el root la revocó (allowedFeatures=false): no se devuelve
  assert.equal(v.features.watermark, true)
  // NUNCA se devuelve lo que el root no permitió ni lo reservado
  for (const hidden of ['sheetsEnabled', 'activityLog', 'whatsappAudio', 'markerEditor', 'whatsappTrazabilidad', 'locationsEnabled', 'operationTypesLimit']) {
    assert.equal(hidden in v.features, false, hidden)
  }
  assert.equal(v.emailTo, 'bodega@empresa.co')
  assert.equal(v.operationTypesLimit, 5)
  assert.equal(v.lastChange, null)
})

test('GET tracer-features: sin sendEmail permitido emailTo es null; sin el módulo available=false y features vacío', async () => {
  tracerDoc = { companyId: 'c1', allowedFeatures: { addProduct: true }, emailTo: 'secreto@empresa.co' }
  assert.equal((await json(await call('/settings/tracer-features'))).emailTo, null)
  companies.c1.enabledModules = ['dashboard'] as never
  const v = await json(await call('/settings/tracer-features'))
  assert.deepEqual({ available: v.available, features: v.features, emailTo: v.emailTo }, { available: false, features: {}, emailTo: null })
  tracerDoc = null
  companies.c1.enabledModules = [...ALL] as never
  const d = await json(await call('/settings/tracer-features'))
  assert.equal(d.available, true)
  assert.equal(d.features.addProduct, true) // default-on sin documento
  assert.equal('sendEmail' in d.features, false)
})

test('PUT tracer-features: aplica, devuelve el estado nuevo, conserva adminPrefs y audita con el correo enmascarado', async () => {
  const r = await call('/settings/tracer-features', { method: 'PUT', body: { features: { pasteImage: true, sendEmail: false }, emailTo: 'ana@empresa.co, luis@otra.co' } })
  assert.equal(r.status, 200)
  const v = await json(r)
  assert.equal(v.features.pasteImage, true)
  assert.equal(v.features.sendEmail, false)
  assert.equal(v.emailTo, 'ana@empresa.co, luis@otra.co')
  assert.deepEqual(tracerDoc!.adminPrefs, { pasteImage: true, sendEmail: false })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].area, 'tracer-features')
  const byKey = Object.fromEntries(audits[0].changes.map((c) => [c.key, c]))
  assert.deepEqual(Object.keys(byKey).sort(), ['emailTo', 'pasteImage', 'sendEmail'])
  assert.equal(byKey.emailTo.before, 'b***@empresa.co')
  assert.equal(byKey.emailTo.after, 'a***@empresa.co, l***@otra.co')
  assert.ok(!JSON.stringify(audits[0]).includes('bodega@empresa.co'))
  assert.equal(v.lastChange.actorName, 'Ana Admin')
  // repetir lo mismo no vuelve a auditar
  await call('/settings/tracer-features', { method: 'PUT', body: { features: { pasteImage: true } } })
  assert.equal(audits.length, 1)
})

test('PUT tracer-features: errores 400/403/409 sin escribir', async () => {
  const put = (body: unknown) => call('/settings/tracer-features', { method: 'PUT', body })
  let r = await put({ features: { pasteImage: 'si' } })
  assert.equal(r.status, 400); assert.equal((await json(r)).message, 'Los valores deben ser verdadero o falso.')
  r = await put({ emailTo: 'malo@, otro' })
  assert.equal(r.status, 400)
  let b = await json(r)
  assert.equal(b.code, 'INVALID_EMAIL'); assert.deepEqual(b.details.invalid, ['malo@', 'otro']); assert.equal(b.message, 'Revisa estos correos: malo@, otro.')
  r = await put({ emailTo: 'a@b.co,c@d.co,e@f.co,g@h.co,i@j.co,k@l.co' })
  assert.equal(r.status, 400); assert.equal((await json(r)).code, 'INVALID_EMAIL')
  r = await put({ features: { whatsappTrazabilidad: true, locationsEnabled: false, mfeEnabled: true, operationTypesLimit: 3, pasteImage: true } })
  assert.equal(r.status, 403)
  b = await json(r)
  assert.equal(b.code, 'ROOT_ONLY_FEATURE'); assert.deepEqual(b.details.keys.sort(), ['locationsEnabled', 'mfeEnabled', 'operationTypesLimit', 'whatsappTrazabilidad'])
  r = await put({ features: { activityLog: true } }) // no permitida por el root
  assert.equal(r.status, 403)
  b = await json(r)
  assert.equal(b.code, 'FEATURE_NOT_ALLOWED'); assert.deepEqual(b.details.keys, ['activityLog'])
  tracerDoc = { companyId: 'c1', allowedFeatures: { addProduct: true } } // sin sendEmail permitido
  r = await put({ emailTo: 'a@b.co' })
  assert.equal(r.status, 403); assert.deepEqual((await json(r)).details.keys, ['emailTo'])
  companies.c1.enabledModules = ['dashboard'] as never
  r = await put({ features: { addProduct: false } })
  assert.equal(r.status, 409); assert.equal((await json(r)).code, 'TRAZABILIDAD_DISABLED')
  assert.equal(tracerWrites, 0)
  assert.equal(audits.length, 0)
})

test('PUT tracer-features: cuerpo vacío no escribe; claves desconocidas se ignoran; empresa ajena inalcanzable', async () => {
  const r = await call('/settings/tracer-features', { method: 'PUT', body: {} })
  assert.equal(r.status, 200)
  assert.equal(tracerWrites, 0)
  const u = await call('/settings/tracer-features', { method: 'PUT', body: { features: { inventada: true } } })
  assert.equal(u.status, 200)
  assert.equal(tracerWrites, 0)
  // admin2 no tiene Trazabilidad permitida en su documento (no existe): lee el de SU empresa, nunca el de c1
  tracerDoc = null
  const o = await json(await call('/settings/tracer-features', { as: 'admin2' }))
  assert.equal('sendEmail' in o.features, false)
})

test('paridad: el puente y GET /trazabilidad/api/settings/features salen de la misma función (buildFeatureView)', async () => {
  const view = buildFeatureView(tracerDoc)
  const b = await json(await call('/settings/tracer-features'))
  for (const [k, v] of Object.entries(b.features)) assert.equal(v, (view.effective as any)[k], k)
  assert.equal(b.operationTypesLimit, view.operationTypesLimit)
})
