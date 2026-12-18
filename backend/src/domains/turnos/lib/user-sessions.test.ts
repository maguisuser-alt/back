import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceLabel, parseSessionLimit, resolveSessionLimit, sessionsToClose } from './user-sessions.js'

test('límite: el del usuario manda; si no, el de la empresa; 0 = sin límite', () => {
  assert.equal(resolveSessionLimit(undefined, undefined), 0)
  assert.equal(resolveSessionLimit(null, 2), 2)
  assert.equal(resolveSessionLimit(1, 3), 1)
  assert.equal(resolveSessionLimit(0, 3), 0, 'el root puede quitarle el límite a un usuario')
  assert.equal(resolveSessionLimit('x', 2), 2, 'valor inválido del usuario se ignora')
  assert.equal(resolveSessionLimit(99, 0), 20, 'tope de 20')
})

test('límite: valida lo que manda el root', () => {
  assert.deepEqual(parseSessionLimit(1, false), { ok: true, value: 1 })
  assert.deepEqual(parseSessionLimit('3', false), { ok: true, value: 3 })
  assert.deepEqual(parseSessionLimit(0, false), { ok: true, value: 0 })
  assert.deepEqual(parseSessionLimit(null, true), { ok: true, value: null })
  assert.equal(parseSessionLimit(null, false).ok, false)
  assert.equal(parseSessionLimit(-1, true).ok, false)
  assert.equal(parseSessionLimit(21, true).ok, false)
  assert.equal(parseSessionLimit(1.5, true).ok, false)
})

test('al abrir una sesión nueva se cierran las más antiguas que sobren', () => {
  const s = (sid: string, createdAt: string) => ({ sid, createdAt })
  const open = [s('a', '2026-12-01'), s('c', '2026-12-03'), s('b', '2026-12-02')]
  assert.deepEqual(sessionsToClose(open, 0), [], 'sin límite no cierra nada')
  assert.deepEqual(sessionsToClose(open, 1).sort(), ['a', 'b', 'c'], 'un solo dispositivo: se cierran todas las anteriores')
  assert.deepEqual(sessionsToClose(open, 2).sort(), ['a', 'b'], 'dos dispositivos: queda la más reciente + la nueva')
  assert.deepEqual(sessionsToClose(open, 4), [], 'cabe')
  // enforceLimit (sin sesión nueva) usa limit + 1: con límite 2 conserva las 2 más recientes.
  assert.deepEqual(sessionsToClose(open, 3), ['a'])
})

test('nombre del dispositivo para el panel', () => {
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 14) AppleWebKit Chrome/120 Mobile Safari/537'), 'Chrome · Android')
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17 Mobile Safari/604'), 'Safari · iPhone/iPad')
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120'), 'Edge · Windows')
  assert.equal(deviceLabel(undefined), 'Navegador · Otro')
})
