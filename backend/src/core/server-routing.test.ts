import { test } from 'node:test'
import assert from 'node:assert/strict'
import { __setRoutingCacheForTests, cachedServerRouting, parsePreferred } from './server-routing.js'

test('server-routing: solo acepta primary o fallback', () => {
  assert.equal(parsePreferred('primary'), 'primary')
  assert.equal(parsePreferred('fallback'), 'fallback')
  assert.equal(parsePreferred('otro'), null)
  assert.equal(parsePreferred(undefined), null)
})

test('server-routing: /health usa el valor en caché sin esperar a Mongo', () => {
  __setRoutingCacheForTests({ preferred: 'fallback', updatedAt: '2026-12-18T00:00:00.000Z', updatedBy: 'root' })
  assert.equal(cachedServerRouting().preferred, 'fallback')
  __setRoutingCacheForTests(null)
})
