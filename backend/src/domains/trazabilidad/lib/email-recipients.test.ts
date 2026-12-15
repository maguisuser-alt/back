import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_RECIPIENTS, parseRecipients } from './email-recipients.ts'

test('acepta varios correos con distintos separadores, sin repetidos y en minúscula', () => {
  const r = parseRecipients('Ana@Empresa.co, juan@x.com; ana@empresa.co\nluis@mail.com.co')
  assert.deepEqual(r, { ok: true, list: ['ana@empresa.co', 'juan@x.com', 'luis@mail.com.co'] })
  assert.deepEqual(parseRecipients(['a@b.co', 'c@d.co']), { ok: true, list: ['a@b.co', 'c@d.co'] })
})

test('rechaza vacíos, inválidos y demasiados', () => {
  assert.equal((parseRecipients('  ') as { code: string }).code, 'NO_RECIPIENTS')
  const bad = parseRecipients('ana@empresa.co, juan@, pedro')
  assert.equal(bad.ok, false)
  assert.deepEqual((bad as { invalid: string[] }).invalid, ['juan@', 'pedro'])
  const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `u${i}@x.co`).join(',')
  assert.equal((parseRecipients(many) as { code: string }).code, 'TOO_MANY_RECIPIENTS')
})
