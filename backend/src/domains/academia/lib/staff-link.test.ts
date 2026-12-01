import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cargoFor, createAttemptLimiter, isReservedDocument, isValidPin, isWeakPin, staffRoleFor } from './staff-link.js'

test('rol en Horarios según el rol de turnos', () => {
  assert.equal(staffRoleFor('admin'), 'admin')
  assert.equal(staffRoleFor('supervisor'), 'supervisor')
  assert.equal(staffRoleFor('operativo'), 'docente')
  assert.equal(staffRoleFor('docente'), 'docente')
  assert.equal(staffRoleFor('estudiante'), 'estudiante')
  assert.equal(staffRoleFor(undefined), 'docente')
  assert.equal(cargoFor('supervisor'), 'Coordinador')
  assert.equal(cargoFor('docente', ' Auxiliar logístico '), 'Auxiliar logístico')
})

test('PIN de 4 a 6 dígitos; los fáciles se rechazan', () => {
  assert.equal(isValidPin('4821'), true)
  assert.equal(isValidPin('482193'), true)
  assert.equal(isValidPin('123'), false)
  assert.equal(isValidPin('1234567'), false)
  assert.equal(isValidPin('12a4'), false)
  assert.equal(isValidPin(4821), false)
  assert.equal(isWeakPin('1111'), true)
  assert.equal(isWeakPin('1234'), true)
  assert.equal(isWeakPin('654321'), true)
  assert.equal(isWeakPin('4821'), false)
})

test('el usuario puente interno no puede ingresar por documento', () => {
  assert.equal(isReservedDocument('embed-admin-abc'), true)
  assert.equal(isReservedDocument('1045678901'), false)
})

test('límite de intentos: bloquea tras 5 fallos y se libera al pasar la ventana', () => {
  const l = createAttemptLimiter({ max: 5, windowMs: 60_000 })
  for (let i = 0; i < 4; i++) l.fail('doc', 1000 + i)
  assert.equal(l.blockedFor('doc', 2000), 0)
  l.fail('doc', 1004)
  assert.ok(l.blockedFor('doc', 2000) > 0)
  assert.equal(l.blockedFor('doc', 1000 + 60_001), 0, 'el primer fallo ya salió de la ventana')
  l.reset('doc')
  assert.equal(l.blockedFor('doc', 2000), 0)
  assert.equal(l.blockedFor('otro', 2000), 0)
})
