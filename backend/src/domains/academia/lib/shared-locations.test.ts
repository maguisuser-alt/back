import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkedCompanies, mergeLocations } from './shared-locations.js'

const loc = (id: string, companyId: string, nombre = id) => ({ id, companyId, nombre, createdAt: '2026-12-01' })

test('sedes: las instituciones vinculadas ven las de Klock; las demás, las propias', () => {
  const linked = linkedCompanies([{ id: 'acad-1', externalId: 'klock-1' }, { id: 'acad-2' }])
  assert.deepEqual([...linked], [['acad-1', 'klock-1']])
  const merged = mergeLocations(
    [loc('l-viejo', 'acad-1'), loc('l-dup', 'acad-1', 'copia vieja'), loc('l-propia', 'acad-2')],
    [loc('l-dup', 'klock-1', 'Sede Norte'), loc('l-nueva', 'klock-1'), loc('l-otra', 'klock-9')],
    linked,
  )
  const byId = Object.fromEntries(merged.map((l) => [l.id, l]))
  assert.equal(byId['l-dup'].nombre, 'Sede Norte', 'manda la de Klock')
  assert.equal(byId['l-dup'].companyId, 'acad-1', 'con el id de la institución')
  assert.equal(byId['l-nueva'].companyId, 'acad-1')
  assert.ok(byId['l-viejo'], 'la que aún no se migró sigue visible')
  assert.ok(byId['l-propia'], 'institución sin vínculo conserva las suyas')
  assert.equal(byId['l-otra'], undefined, 'sedes de empresas sin institución no aparecen')
  assert.equal(merged.length, 4)
})
