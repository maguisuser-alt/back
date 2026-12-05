import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initAuthCreds } from '@whiskeysockets/baileys'
import { isLinked } from './auth-mongo.js'

test('isLinked: credenciales nuevas (sin escanear) no están vinculadas', () => {
  assert.equal(isLinked(initAuthCreds()), false)
  assert.equal(isLinked(null), false)
})

test('isLinked: con teléfono (QR escaneado o código usado) sí', () => {
  const qr = { ...initAuthCreds(), me: { id: '573001234567:12@s.whatsapp.net' } }
  assert.equal(isLinked(qr), true)
  const code = { ...initAuthCreds(), registered: true }
  assert.equal(isLinked(code), true)
})
