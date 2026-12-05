import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidShareSignature, shareSignature, toPublicShare } from './share-link.ts'

test('QA-10: la firma del enlace público valida solo su propio código', () => {
  const s = shareSignature('OP-20261205-001')
  assert.equal(isValidShareSignature('OP-20261205-001', s), true)
  assert.equal(isValidShareSignature('OP-20261205-002', s), false)
  assert.equal(isValidShareSignature('OP-20261205-001', undefined), false)
})

test('QA-10: la vista pública no expone URLs de fotos ni la empresa', () => {
  const out = toPublicShare({ trackingCode: 'X', companyId: 'c1', photos: [{ driveUrl: 'https://x/y.jpg', fileId: 'k', comment: 'nota' }], lineaBlanca: [{ productCode: 'P', photos: [{ driveUrl: 'https://x' }] }] })
  const json = JSON.stringify(out)
  assert.equal(json.includes('https://'), false)
  assert.equal(json.includes('c1'), false)
  assert.equal((out.lineaBlanca as Array<{ photos: unknown[] }>)[0].photos.length, 1)
})
