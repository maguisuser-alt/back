import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildJourney, isSameProduct } from './product-journey.js'

const op = (trackingCode: string, at: string, products: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  trackingCode, operationType: 'PRODUCTOS_ENTRANTES', operatorName: 'Ana', status: 'COMPLETADO', photos: [],
  createdAt: at, updatedAt: at, lineaBlanca: products, ...extra,
}) as never

test('mismo producto por código, orden o "CÓDIGO · DESCRIPCIÓN"', () => {
  assert.equal(isSameProduct({ productCode: 'ABC-1' }, 'abc-1'), true)
  assert.equal(isSameProduct({ productCode: 'ABC-1 · NEVERA', orderCode: 'ORD9' }, 'ORD9'), true)
  assert.equal(isSameProduct({ productCode: 'ABC-1 · NEVERA' }, 'ABC-1'), true)
  assert.equal(isSameProduct({ productCode: 'ABC-10' }, 'ABC-1'), false)
})

test('recorrido en orden con lugares, solo de registros que existen', () => {
  const bodega = { type: 'lugar', id: 'l1', name: 'Bodega' }
  const camion = { type: 'vehiculo', id: 'ABC123', name: 'ABC123' }
  const steps = buildJourney(
    [
      op('TR-2', '2026-12-10T10:00:00Z', [{ productCode: 'P1', status: 'EN_PROCESO', photos: [{ fileId: 'f1' }, { fileId: 'note' }], createdAt: '2026-12-10T11:00:00Z' }], { operationType: 'PRODUCTOS_SALIENTES', status: 'EN_PROCESO', vehiclePlate: 'ABC123', origin: bodega, destination: camion, isTransfer: true }),
      op('TR-1', '2026-12-01T09:00:00Z', [{ productCode: 'P1', status: 'COMPLETADO', photos: [], createdAt: '' }], { locationName: 'Bodega' }),
      op('TR-3', '2026-12-05T09:00:00Z', [{ productCode: 'OTRO', status: 'COMPLETADO', photos: [], createdAt: '2026-12-05T09:00:00Z' }]),
    ],
    [
      { trackingCode: 'TR-1', from: null, to: bodega, at: '2026-12-01T09:00:00Z' },
      { trackingCode: 'TR-BORRADO', from: bodega, to: camion, at: '2026-12-03T09:00:00Z' },
    ],
    'p1',
  )
  assert.deepEqual(steps.map((s) => s.trackingCode), ['TR-1', 'TR-2'], 'TR-3 no tiene el producto; TR-BORRADO ya no existe')
  assert.equal(steps[0].to?.name, 'Bodega')
  assert.equal(steps[0].at, '2026-12-01T09:00:00Z', 'sin fecha del producto usa la del registro')
  assert.equal(steps[1].from?.name, 'Bodega')
  assert.equal(steps[1].to?.name, 'ABC123')
  assert.equal(steps[1].photos, 1, 'las notas no cuentan como fotos')
  assert.equal(steps[1].productStatus, 'EN_PROCESO')
})
