import { test } from 'node:test'
import assert from 'node:assert/strict'
import { klockEntryDenied } from './klock-entry.js'

test('acceso a Klock por cargo', () => {
  const pos = (klockAccess?: boolean) => ({ id: 'p1', klockAccess })
  assert.equal(klockEntryDenied({ role: 'operativo', positionId: 'p1' }, pos(false)), true)
  assert.equal(klockEntryDenied({ role: 'estudiante', positionId: 'p1' }, pos(false)), true)
  assert.equal(klockEntryDenied({ role: 'operativo', positionId: 'p1' }, pos(true)), false)
  assert.equal(klockEntryDenied({ role: 'operativo', positionId: 'p1' }, pos()), false, 'cargo viejo sin el campo: entra')
  assert.equal(klockEntryDenied({ role: 'admin', positionId: 'p1' }, pos(false)), false, 'el admin siempre entra')
  assert.equal(klockEntryDenied({ role: 'operativo' }, pos(false)), false, 'sin cargo: entra')
  assert.equal(klockEntryDenied({ role: 'operativo', positionId: 'p2' }, pos(false)), false, 'otro cargo')
  assert.equal(klockEntryDenied({ role: 'operativo', positionId: 'p1' }, null), false)
})
