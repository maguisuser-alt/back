import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildHeader, groupGeneralItems, mapLimit, productCaption, typeLabel } from './wa-message'

test('nombre del tipo: configurado, de fábrica o legible', () => {
  assert.equal(typeLabel('PRODUCTOS_SALIENTES'), 'Operación saliente')
  assert.equal(typeLabel('DEVOLUCIONES'), 'Devoluciones')
  assert.equal(typeLabel('DEV_TIENDA', [{ id: 'DEV_TIENDA', label: 'Devolución de tienda' }]), 'Devolución de tienda')
  assert.equal(typeLabel(''), '')
})

test('encabezado con todos los datos y el índice de productos', () => {
  const txt = buildHeader({
    trackingCode: 'OP-20261203-003', type: 'Operación saliente', plate: 'WPW143', operator: 'Joan Hernandez',
    route: '📍 Lugar: Europark - Ditransa', start: '3/12/2026, 4:26 a. m.', end: '3/12/2026, 5:10 a. m.',
    totals: '📷 20 foto(s) · 📦 4 producto(s)',
    products: [{ code: '54-1715524', desc: 'VD NEVERA NO FROST\nOrigen: usd428', photos: 4 }, { code: '54-1715525', photos: 0 }],
  }, null)
  assert.match(txt, /^📋 \*REGISTRO OP-20261203-003\*/)
  assert.match(txt, /Operación saliente · 🚚 WPW143/)
  assert.match(txt, /👤 Operador: Joan Hernandez/)
  assert.match(txt, /📍 Lugar: Europark - Ditransa/)
  assert.match(txt, /✅ Finalizado: 3\/12\/2026, 5:10 a\. m\./)
  assert.match(txt, /\*Productos \(2\)\*/)
  assert.match(txt, /1\. 54-1715524 — VD NEVERA NO FROST \(4 📷\)/)
  assert.match(txt, /2\. 54-1715525$/m)
})

test('encabezado solo con los campos elegidos', () => {
  const txt = buildHeader({ trackingCode: 'OP-1', type: 'Actividad', plate: 'ABC', operator: 'Ana', totals: '📷 1 foto(s)' }, ['operador'])
  assert.equal(txt, '📋 *REGISTRO OP-1*\n\n👤 Operador: Ana')
  assert.equal(buildHeader({ trackingCode: 'OP-2', operator: 'Ana' }, []), '📋 *REGISTRO OP-2*\n👤 Ana')
})

test('texto de cada producto con su número', () => {
  assert.equal(productCaption({ code: 'A1', desc: 'Silla', notes: ['golpe', 'golpe', ' '] }, 0, 4), '📦 1/4 · *A1*\nSilla\n📝 golpe')
  assert.equal(productCaption({ code: 'A1' }, 0, 1), '📦 *A1*')
})

test('fotos generales: sueltas sin comentario van juntas en álbum', () => {
  const img = (comment = '', groupId?: string) => ({ kind: 'image' as const, comment, groupId })
  // 17 fotos sueltas (caso real): antes 17 mensajes con pausa, ahora 2 álbumes.
  const many = groupGeneralItems(Array.from({ length: 17 }, () => img()))
  assert.deepEqual(many.map((s) => s.kind === 'photos' ? s.indices.length : 0), [10, 7])
  // Comentario: va sola con su texto; una nota corta el álbum y respeta el orden.
  assert.deepEqual(groupGeneralItems([img(), img(), img('golpe'), { kind: 'note' }, img(), { kind: 'skip' }, img()]), [
    { kind: 'photos', indices: [0, 1] },
    { kind: 'photos', indices: [2], caption: 'golpe' },
    { kind: 'note', index: 3 },
    { kind: 'photos', indices: [4, 6] },
  ])
  // Mismo groupId: un álbum con el comentario de la primera.
  assert.deepEqual(groupGeneralItems([img('lado A', 'g1'), img('', 'g1'), img('', 'g2')]), [
    { kind: 'photos', indices: [0, 1], caption: 'lado A' },
    { kind: 'photos', indices: [2] },
  ])
  assert.deepEqual(groupGeneralItems([]), [])
})

test('mapLimit: concurrencia acotada y orden conservado', async () => {
  let active = 0
  let peak = 0
  const r = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
    active++; peak = Math.max(peak, active)
    await new Promise((res) => setTimeout(res, n * 5))
    active--
    return n * 10
  })
  assert.deepEqual(r, [50, 10, 30, 20, 40])
  assert.equal(peak, 2)
})
