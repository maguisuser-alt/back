import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandingEtag, buildBrandingView, etagMatches, sessionBranding, validatePrimaryColor } from './branding.ts'
import { actorLabel, diffChanges, maskEmail, maskEmailList, recordConfigAudit, toLastChange } from './config-audit.ts'
import { parseEmailList } from './tracer-bridge.ts'

test('validatePrimaryColor: #RRGGBB en cualquier caja → mayúsculas; null restablece; lo demás INVALID_COLOR', () => {
  assert.deepEqual(validatePrimaryColor('#0e7c66'), { ok: true, value: '#0E7C66' })
  assert.deepEqual(validatePrimaryColor(' #AbCdEf '), { ok: true, value: '#ABCDEF' })
  assert.deepEqual(validatePrimaryColor(null), { ok: true, value: null })
  for (const bad of ['#fff', '0E7C66', '#GGGGGG', '#0E7C660', 'rgb(1,2,3)', '', 7, undefined, {}, '#0E7C66; background:url(x)']) {
    const r = validatePrimaryColor(bad)
    assert.equal(r.ok, false, String(bad))
    assert.equal((r as { code: string }).code, 'INVALID_COLOR')
  }
})

test('BrandingView: empresa sin marca (documento viejo) = violeta Klock, versión 0, sin logo', () => {
  const v = buildBrandingView({ id: 'c1' }, null)
  assert.deepEqual(v, { companyId: 'c1', primaryColor: null, version: 0, logo: null, updatedAt: null })
  assert.equal(brandingEtag(v), '"b0-l0"')
  assert.deepEqual(sessionBranding(undefined), { primaryColor: null, version: 0, logoVersion: 0 })
  assert.deepEqual(sessionBranding(null), { primaryColor: null, version: 0, logoVersion: 0 })
})

test('BrandingView: el logo solo se muestra si su versión coincide con la de la empresa', () => {
  const branding = { primaryColor: '#0E7C66', logoVersion: 2, version: 3, updatedAt: 't', updatedByUserId: 'u' }
  const logo = { companyId: 'c1', mime: 'image/png' as const, data: 'QUJD', width: 10, height: 5, version: 2, updatedAt: 't', updatedByUserId: 'u' }
  const v = buildBrandingView({ id: 'c1', branding }, logo)
  assert.equal(v.logo?.dataUrl, 'data:image/png;base64,QUJD')
  assert.equal(brandingEtag(v), '"b3-l2"')
  assert.equal(buildBrandingView({ id: 'c1', branding }, { ...logo, version: 1 }).logo, null) // huérfano
  assert.equal(buildBrandingView({ id: 'c1', branding: { ...branding, logoVersion: undefined } }, logo).logo, null)
  assert.deepEqual(sessionBranding(branding), { primaryColor: '#0E7C66', version: 3, logoVersion: 2 })
})

test('etagMatches: valor exacto, débil, lista y comodín', () => {
  assert.equal(etagMatches('"b1-l0"', '"b1-l0"'), true)
  assert.equal(etagMatches('W/"b1-l0"', '"b1-l0"'), true)
  assert.equal(etagMatches('"x", "b1-l0"', '"b1-l0"'), true)
  assert.equal(etagMatches('*', '"b1-l0"'), true)
  assert.equal(etagMatches('"b2-l0"', '"b1-l0"'), false)
  assert.equal(etagMatches(undefined, '"b1-l0"'), false)
})

test('máscara de correos y diferencias de auditoría', () => {
  assert.equal(maskEmail('ana@dominio.co'), 'a***@dominio.co')
  assert.equal(maskEmail('sin-arroba'), '***')
  assert.equal(maskEmail(''), '')
  assert.equal(maskEmailList('ana@x.co; luis@y.co'), 'a***@x.co, l***@y.co')
  const d = diffChanges({ a: 1, b: null, c: 'x' }, { a: 1, b: undefined, c: 'y', d: true })
  assert.deepEqual(d, [{ key: 'c', before: 'x', after: 'y' }, { key: 'd', before: null, after: true }])
  assert.deepEqual(diffChanges({ a: [1, 2] }, { a: [1, 2] }), [])
})

test('recordConfigAudit: no escribe sin cambios y no lanza si el almacén falla', async () => {
  const docs: unknown[] = []
  assert.equal(await recordConfigAudit({ insertAudit: async (d) => { docs.push(d) } }, { companyId: 'c', area: 'settings', actorUserId: 'u', changes: [] }), false)
  assert.equal(docs.length, 0)
  const origErr = console.error
  console.error = () => {}
  try {
    assert.equal(await recordConfigAudit({ insertAudit: async () => { throw new Error('caído') } }, { companyId: 'c', area: 'settings', actorUserId: 'u', changes: [{ key: 'k', before: 1, after: 2 }] }), false)
  } finally { console.error = origErr }
  assert.equal(await recordConfigAudit({ insertAudit: async (d) => { docs.push(d) } }, { companyId: 'c', area: 'logo', actorUserId: 'root', changes: [{ key: 'k', before: 1, after: 2 }] }), true)
  const d = docs[0] as any
  assert.equal(d.area, 'logo'); assert.ok(d.id); assert.ok(d.at); assert.equal('actorName' in d, false)
  assert.equal(toLastChange(d).actorName, 'Administrador del sistema')
  assert.equal(actorLabel({ actorUserId: 'u', actorName: 'Ana' }), 'Ana')
  assert.equal(toLastChange(null), null)
})

test('parseEmailList: normaliza, valida y limita a 5', () => {
  assert.deepEqual(parseEmailList(' a@b.co ;c@d.co,, '), { ok: true, value: 'a@b.co, c@d.co' })
  assert.deepEqual(parseEmailList(''), { ok: true, value: '' })
  const bad = parseEmailList('a@b.co, x@, y, z@w')
  assert.equal(bad.ok, false)
  assert.deepEqual((bad as any).invalid, ['x@', 'y', 'z@w'])
  assert.equal(parseEmailList('a@b.co,b@b.co,c@b.co,d@b.co,e@b.co,f@b.co').ok, false)
  assert.equal(parseEmailList('a@b.co,b@b.co,c@b.co,d@b.co,e@b.co').ok, true)
  assert.equal(parseEmailList(`${'x'.repeat(250)}@b.co`).ok, false)
})
