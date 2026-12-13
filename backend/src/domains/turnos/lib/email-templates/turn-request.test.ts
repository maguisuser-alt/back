import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnRequestTemplate, turnRequestUpdateTemplate } from './turn-request.ts'

const base = { nombre: 'Carlos', fecha: 'sábado 13 de diciembre', hora: '11:00 - 19:00', sede: 'Bodega Norte', empresa: 'Logística Andina', limite: '13 dic, 7:00 a. m.' }

test('correo de solicitud: asunto, botón Responder y firma de Klock', () => {
  const r = turnRequestTemplate({ ...base, url: 'https://app.klock.co/turno/abc' })
  assert.equal(r.subject, 'Turno del sábado 13 de diciembre en Bodega Norte: confirma tu asistencia')
  assert.match(r.html, /href="https:\/\/app\.klock\.co\/turno\/abc"/)
  assert.match(r.html, />Responder</)
  assert.match(r.text, /Responder: https:\/\/app\.klock\.co\/turno\/abc/)
  assert.match(r.text, /Klock/)
  assert.doesNotMatch(r.html + r.text, /documento|teléfono/i)
})

test('sin enlace no hay botón y los datos se escapan', () => {
  const r = turnRequestTemplate({ ...base, sede: '<script>x</script>', url: null })
  assert.doesNotMatch(r.html, /Responder<\/a>/)
  assert.doesNotMatch(r.html, /<script>x/)
  const bad = turnRequestTemplate({ ...base, url: 'javascript:alert(1)' })
  assert.doesNotMatch(bad.html, /javascript:/)
})

test('recordatorio y aviso al supervisor', () => {
  assert.match(turnRequestTemplate({ ...base, recordatorio: true }).subject, /^Recordatorio: /)
  const u = turnRequestUpdateTemplate({ kind: 'rechazada', trabajador: 'Carlos Pérez', fecha: '13 dic', hora: '11:00', sede: 'Bodega', motivo: 'Cita médica' })
  assert.match(u.subject, /Carlos Pérez rechazó el turno/)
  assert.match(u.html, /Cita médica/)
  assert.match(turnRequestUpdateTemplate({ kind: 'vencida', trabajador: 'X', fecha: 'f', hora: 'h', sede: 's' }).subject, /no respondió a tiempo/)
})
