import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAllowedRemoteUrl, isPrivateIp } from './safe-url.ts'

test('QA-08: IPs privadas, loopback y metadatos de la nube son privadas', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip)
  }
  assert.equal(isPrivateIp('8.8.8.8'), false)
})

test('QA-08: solo URLs https públicas', () => {
  assert.equal(isAllowedRemoteUrl('https://raw.githubusercontent.com/o/r/main/a.pdf'), true)
  assert.equal(isAllowedRemoteUrl('https://169.254.169.254/latest/meta-data'), false)
  assert.equal(isAllowedRemoteUrl('https://localhost/x'), false)
  assert.equal(isAllowedRemoteUrl('https://metadata.google.internal/x'), false)
  assert.equal(isAllowedRemoteUrl('file:///etc/passwd'), false)
  assert.equal(isAllowedRemoteUrl('no es url'), false)
})
