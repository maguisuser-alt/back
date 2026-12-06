import { test } from 'node:test'
import assert from 'node:assert/strict'
import { esMenorDeEdad, normalizePhone, parseFechaNacimiento, sanitizeAcudiente } from './student-contact.js'

test('normalizePhone: celulares de Colombia y números internacionales', () => {
  assert.equal(normalizePhone('300 123 4567'), '573001234567')
  assert.equal(normalizePhone('+57 300 123 4567'), '573001234567')
  assert.equal(normalizePhone('573001234567'), '573001234567')
  assert.equal(normalizePhone('(300) 123-4567'), '573001234567')
  assert.equal(normalizePhone('+1 415 555 0100'), '14155550100')
  assert.equal(normalizePhone('12345'), null)
  assert.equal(normalizePhone('6012345678'), null, 'fijo de 10 dígitos sin + no es celular')
  assert.equal(normalizePhone(''), null)
  assert.equal(normalizePhone(undefined), null)
})

test('sanitizeAcudiente: borrar, vacío, sin nombre, parentesco, correo y recorte', () => {
  assert.deepEqual(sanitizeAcudiente(null), { value: null })
  assert.deepEqual(sanitizeAcudiente(undefined), {})
  assert.deepEqual(sanitizeAcudiente({ nombre: '', telefono: '', correo: '' }), { value: null }, 'todo vacío = sin acudiente')
  assert.equal(sanitizeAcudiente({ telefono: '3001234567' }).error, 'El acudiente necesita nombre.')
  assert.equal(sanitizeAcudiente({ nombre: 'Marta', parentesco: 'vecina' }).value?.parentesco, 'otro')
  assert.equal(sanitizeAcudiente({ nombre: 'Marta', parentesco: 'Mamá' }).value?.parentesco, 'madre')
  const malCorreo = sanitizeAcudiente({ nombre: 'Marta', correo: 'no-es-correo' })
  assert.equal(malCorreo.campo, 'acudiente.correo')
  const malTel = sanitizeAcudiente({ nombre: 'Marta', telefono: '123' })
  assert.equal(malTel.campo, 'acudiente.telefono')
  const largo = sanitizeAcudiente({ nombre: 'x'.repeat(300), telefono: '300 444 5566', correo: 'Marta@Correo.com' })
  assert.equal(largo.value?.nombre.length, 120)
  assert.equal(largo.value?.telefono, '573004445566')
  assert.equal(largo.value?.correo, 'marta@correo.com')
  assert.equal(sanitizeAcudiente('texto').error, 'Acudiente no válido.')
})

test('parseFechaNacimiento: formato, futuro y antes de 1900', () => {
  assert.equal(parseFechaNacimiento('2011-04-03', '2026-12-06'), '2011-04-03')
  assert.equal(parseFechaNacimiento('2027-01-01', '2026-12-06'), null, 'futura')
  assert.equal(parseFechaNacimiento('1899-12-31', '2026-12-06'), null)
  assert.equal(parseFechaNacimiento('03/04/2011', '2026-12-06'), null)
  assert.equal(parseFechaNacimiento('2011-02-30', '2026-12-06'), null, 'día inexistente')
})

test('esMenorDeEdad: el día del cumpleaños 18 ya es mayor', () => {
  assert.equal(esMenorDeEdad('2008-12-06', '2026-12-06'), false, 'cumple 18 hoy')
  assert.equal(esMenorDeEdad('2008-12-07', '2026-12-06'), true, 'cumple 18 mañana')
  assert.equal(esMenorDeEdad('2011-04-03', '2026-12-06'), true)
  assert.equal(esMenorDeEdad('1990-01-01', '2026-12-06'), false)
})
