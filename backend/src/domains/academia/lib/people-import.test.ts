import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkImportPayload, MAX_IMPORT_ROWS, normalizeTipoDocumento, validateImportRows } from './people-import.js'

const HOY = '2026-12-06'
const none = new Map<string, string>()

test('filas válidas mínimas: nombre y documento; tipo CC por defecto; correo vacío permitido', () => {
  const [r] = validateImportRows([{ nombreCompleto: '  Ana   Ruiz ', numeroDocumento: '1020304050', correo: '' }], none, none, HOY)
  assert.equal(r.estado, 'valida')
  if (r.estado !== 'valida') return
  assert.equal(r.fila, 1)
  assert.deepEqual(r.data, { nombreCompleto: 'Ana Ruiz', tipoDocumento: 'CC', numeroDocumento: '1020304050', correo: '' })
})

test('nombre o documento faltante → error por campo', () => {
  const [a, b] = validateImportRows([{ numeroDocumento: '1020304050' }, { nombreCompleto: 'Ana', numeroDocumento: '12 34' }], none, none, HOY)
  assert.equal(a.estado, 'error')
  if (a.estado === 'error') assert.equal(a.errores[0].campo, 'nombreCompleto')
  assert.equal(b.estado, 'error')
  if (b.estado === 'error') assert.equal(b.errores[0].campo, 'numeroDocumento', 'con espacios no es válido')
})

test('tipo de documento con nombre largo o abreviado', () => {
  assert.equal(normalizeTipoDocumento('Tarjeta de identidad'), 'TI')
  assert.equal(normalizeTipoDocumento('CÉDULA DE CIUDADANÍA'), 'CC')
  assert.equal(normalizeTipoDocumento('c.c.'), 'CC')
  assert.equal(normalizeTipoDocumento('Registro civil'), 'RC')
  assert.equal(normalizeTipoDocumento('ppt'), 'PPT')
  assert.equal(normalizeTipoDocumento('licencia'), null)
  const [r] = validateImportRows([{ nombreCompleto: 'Ana', numeroDocumento: '10203', tipoDocumento: 'licencia' }], none, none, HOY)
  assert.equal(r.estado, 'error')
})

test('documento repetido dentro del archivo: error en la segunda aparición, con la fila de la primera', () => {
  const res = validateImportRows([
    { fila: 4, nombreCompleto: 'Ana', numeroDocumento: '10203040' },
    { fila: 9, nombreCompleto: 'Otra', numeroDocumento: '10203040' },
  ], none, none, HOY)
  assert.equal(res[0].estado, 'valida')
  assert.equal(res[1].estado, 'error')
  if (res[1].estado === 'error') {
    assert.equal(res[1].fila, 9, 'fila respetada')
    assert.equal(res[1].errores[0].mensaje, 'Documento repetido en la fila 4.')
  }
})

test('documento que ya existe en la institución → existente (no se modifica)', () => {
  const [r] = validateImportRows([{ nombreCompleto: 'Ana', numeroDocumento: '10203040', correo: 'ana@x.co' }], new Map([['10203040', 'user-1']]), new Map([['ana@x.co', 'user-1']]), HOY)
  assert.equal(r.estado, 'existente')
  if (r.estado === 'existente') assert.equal(r.userId, 'user-1')
})

test('correo que usa otra persona → error', () => {
  const [r] = validateImportRows([{ nombreCompleto: 'Ana', numeroDocumento: '10203040', correo: 'Profe@X.co' }], none, new Map([['profe@x.co', 'user-doc']]), HOY)
  assert.equal(r.estado, 'error')
  if (r.estado === 'error') assert.equal(r.errores[0].campo, 'correo')
})

test('teléfono del acudiente inválido → error con campo acudiente.telefono', () => {
  const [r] = validateImportRows([{ nombreCompleto: 'Ana', numeroDocumento: '10203040', acudiente: { nombre: 'Marta', telefono: '123' } }], none, none, HOY)
  assert.equal(r.estado, 'error')
  if (r.estado === 'error') assert.equal(r.errores[0].campo, 'acudiente.telefono')
})

test('acudiente, teléfono y fecha de nacimiento válidos quedan normalizados', () => {
  const [r] = validateImportRows([{
    nombreCompleto: 'Ana', numeroDocumento: '1.020.304', telefono: '300 111 2233', fechaNacimiento: '2011-04-03', codigo: 'A-12',
    acudiente: { nombre: 'Marta Ruiz', parentesco: 'Mamá', telefono: '3004445566' },
  }], none, none, HOY)
  assert.equal(r.estado, 'valida')
  if (r.estado !== 'valida') return
  assert.equal(r.data.numeroDocumento, '1020304', 'sin puntos de miles')
  assert.equal(r.data.telefono, '573001112233')
  assert.deepEqual(r.data.acudiente, { nombre: 'Marta Ruiz', parentesco: 'madre', telefono: '573004445566' })
  assert.equal(r.data.fechaNacimiento, '2011-04-03')
})

test('límite de filas y cuerpo vacío', () => {
  assert.equal(checkImportPayload([{}]), null)
  assert.match(String(checkImportPayload([])), /al menos una/)
  assert.match(String(checkImportPayload('x')), /al menos una/)
  assert.match(String(checkImportPayload(new Array(MAX_IMPORT_ROWS + 1).fill({}))), /Máximo 500/)
  assert.equal(checkImportPayload(new Array(MAX_IMPORT_ROWS).fill({})), null)
})
