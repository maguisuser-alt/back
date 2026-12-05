import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { domingoDePascua, esFestivoColombia, festivosColombia, recargoDominicalLegal } from './festivos.js'
import { computeHours } from './hours.js'
import { zonedTimeToMs } from './geo.js'

const bog = (fecha: string, hora: string) => new Date(zonedTimeToMs(fecha, hora, 'America/Bogota')).toISOString()

/** Lista fija que tenía el código antes del cálculo automático (regresión: debe coincidir exactamente). */
const LISTA_2026_ANTERIOR = [
  '2026-01-01', '2026-01-12', '2026-03-23', '2026-04-02', '2026-04-03',
  '2026-05-01', '2026-05-18', '2026-06-08', '2026-06-15', '2026-06-29',
  '2026-07-20', '2026-08-07', '2026-08-17', '2026-10-12', '2026-11-02',
  '2026-11-16', '2026-12-08', '2026-12-25',
]

describe('domingoDePascua', () => {
  it('calcula fechas conocidas', () => {
    assert.equal(domingoDePascua(2024).toISOString().slice(0, 10), '2024-03-31')
    assert.equal(domingoDePascua(2025).toISOString().slice(0, 10), '2025-04-20')
    assert.equal(domingoDePascua(2026).toISOString().slice(0, 10), '2026-04-05')
    assert.equal(domingoDePascua(2027).toISOString().slice(0, 10), '2027-03-28')
    assert.equal(domingoDePascua(2028).toISOString().slice(0, 10), '2028-04-16')
  })
})

describe('festivosColombia', () => {
  it('2026 coincide exactamente con la lista fija anterior', () => {
    assert.deepEqual(festivosColombia(2026), LISTA_2026_ANTERIOR)
  })

  it('2027 (calendario oficial)', () => {
    assert.deepEqual(festivosColombia(2027), [
      '2027-01-01', // Año Nuevo
      '2027-01-11', // Reyes (6 ene, miércoles → lunes)
      '2027-03-22', // San José (19 mar, viernes → lunes)
      '2027-03-25', // Jueves Santo
      '2027-03-26', // Viernes Santo
      '2027-05-01', // Día del Trabajo (sábado, no se mueve)
      '2027-05-10', // Ascensión
      '2027-05-31', // Corpus Christi
      '2027-06-07', // Sagrado Corazón
      '2027-07-05', // San Pedro y San Pablo (29 jun, martes → lunes)
      '2027-07-20', // Independencia
      '2027-08-07', // Batalla de Boyacá (sábado, no se mueve)
      '2027-08-16', // Asunción (15 ago, domingo → lunes)
      '2027-10-18', // Día de la Raza (12 oct, martes → lunes)
      '2027-11-01', // Todos los Santos (ya es lunes)
      '2027-11-15', // Independencia de Cartagena (11 nov, jueves → lunes)
      '2027-12-08', // Inmaculada Concepción
      '2027-12-25', // Navidad
    ])
  })

  it('todo año tiene 18 festivos (17 días si dos coinciden) y los móviles caen en lunes', () => {
    for (let year = 2024; year <= 2040; year++) {
      const lista = festivosColombia(year)
      assert.ok(lista.length === 18 || lista.length === 17, `año ${year}: ${lista.length}`)
      assert.ok(lista.every((f) => f.startsWith(`${year}-`)), `año ${year}`)
    }
    // 2025: San Pedro y San Pablo y Sagrado Corazón coinciden el lunes 30 de junio
    assert.equal(festivosColombia(2025).length, 17)
    assert.ok(festivosColombia(2025).includes('2025-06-30'))
    const lunes = (f: string) => new Date(f + 'T12:00:00Z').getUTCDay() === 1
    assert.ok(lunes('2027-05-10') && lunes('2027-05-31') && lunes('2027-06-07'))
  })

  it('esFestivoColombia detecta festivos de cualquier año y rechaza días normales', () => {
    assert.equal(esFestivoColombia('2027-01-11'), true)
    assert.equal(esFestivoColombia('2027-01-06'), false)
    assert.equal(esFestivoColombia('2028-12-25'), true)
    assert.equal(esFestivoColombia('2026-03-10'), false)
    assert.equal(esFestivoColombia('fecha-invalida'), false)
  })
})

describe('recargoDominicalLegal (Ley 2466 de 2025)', () => {
  it('aplica la tabla por fecha de vigencia', () => {
    assert.equal(recargoDominicalLegal('2025-06-30'), 75)
    assert.equal(recargoDominicalLegal('2025-07-01'), 80)
    assert.equal(recargoDominicalLegal('2026-06-30'), 80)
    assert.equal(recargoDominicalLegal('2026-07-01'), 90)
    assert.equal(recargoDominicalLegal('2027-06-30'), 90)
    assert.equal(recargoDominicalLegal('2027-07-01'), 100)
    assert.equal(recargoDominicalLegal('2030-01-01'), 100)
  })

  it('computeHours usa el recargo legal si la empresa no configuró uno', () => {
    // 2026-12-06 es domingo → 90 %
    const r = computeHours({ fecha: '2026-12-06', valorHora: 10000, checkIn: bog('2026-12-06', '08:00'), checkOut: bog('2026-12-06', '10:00') })
    assert.equal(r.recargoDominical, 90)
    assert.equal(r.subtotalDominical, 38000) // 2 × 10000 × 1,9
  })

  it('computeHours respeta el recargo configurado por la empresa', () => {
    const r = computeHours({ fecha: '2026-12-06', valorHora: 10000, recargoDominical: 75, checkIn: bog('2026-12-06', '08:00'), checkOut: bog('2026-12-06', '10:00') })
    assert.equal(r.recargoDominical, 75)
  })

  it('computeHours detecta festivos de 2027', () => {
    const r = computeHours({ fecha: '2027-01-11', checkIn: bog('2027-01-11', '08:00'), checkOut: bog('2027-01-11', '16:00') })
    assert.equal(r.esFestivo, true)
    assert.equal(r.horasFestivas, 8)
  })
})
