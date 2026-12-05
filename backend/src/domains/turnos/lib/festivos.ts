/**
 * Festivos de Colombia y recargos legales por fecha (cálculo puro, sin base de datos).
 *
 * Festivos (Ley 51 de 1983, "Ley Emiliani"):
 * - Fijos: no se mueven aunque caigan en fin de semana.
 * - Emiliani: si no caen en lunes, se trasladan al lunes siguiente.
 * - Dependientes de Pascua: Jueves y Viernes Santo (no se mueven); Ascensión,
 *   Corpus Christi y Sagrado Corazón (se trasladan al lunes siguiente).
 */

/** Festivos que no se trasladan: [mes, día]. */
const FIJOS: ReadonlyArray<readonly [number, number]> = [
  [1, 1],   // Año Nuevo
  [5, 1],   // Día del Trabajo
  [7, 20],  // Independencia
  [8, 7],   // Batalla de Boyacá
  [12, 8],  // Inmaculada Concepción
  [12, 25], // Navidad
]

/** Festivos que se trasladan al lunes siguiente (Ley Emiliani): [mes, día]. */
const EMILIANI: ReadonlyArray<readonly [number, number]> = [
  [1, 6],   // Reyes Magos
  [3, 19],  // San José
  [6, 29],  // San Pedro y San Pablo
  [8, 15],  // Asunción de la Virgen
  [10, 12], // Día de la Raza
  [11, 1],  // Todos los Santos
  [11, 11], // Independencia de Cartagena
]

/** Desplazamientos en días respecto al Domingo de Pascua. `lunes` = se traslada al lunes siguiente. */
const PASCUA: ReadonlyArray<{ dias: number; lunes: boolean }> = [
  { dias: -3, lunes: false }, // Jueves Santo
  { dias: -2, lunes: false }, // Viernes Santo
  { dias: 39, lunes: true },  // Ascensión del Señor
  { dias: 60, lunes: true },  // Corpus Christi
  { dias: 68, lunes: true },  // Sagrado Corazón de Jesús
]

/** Domingo de Pascua (calendario gregoriano, algoritmo anónimo de Meeus/Jones/Butcher). */
export function domingoDePascua(year: number): Date {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(Date.UTC(year, month - 1, day))
}

const utc = (year: number, month: number, day: number) => new Date(Date.UTC(year, month - 1, day))
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000)
/** Si no es lunes, avanza al lunes siguiente. */
const siguienteLunes = (d: Date) => addDays(d, (8 - d.getUTCDay()) % 7)
const iso = (d: Date) => d.toISOString().slice(0, 10)

const cache = new Map<number, ReadonlySet<string>>()

/** Festivos de Colombia de un año, como fechas YYYY-MM-DD ordenadas. */
export function festivosColombia(year: number): string[] {
  return [...festivosSet(year)].sort()
}

function festivosSet(year: number): ReadonlySet<string> {
  const cached = cache.get(year)
  if (cached) return cached
  const fechas = new Set<string>()
  for (const [m, d] of FIJOS) fechas.add(iso(utc(year, m, d)))
  for (const [m, d] of EMILIANI) fechas.add(iso(siguienteLunes(utc(year, m, d))))
  const pascua = domingoDePascua(year)
  for (const { dias, lunes } of PASCUA) {
    const fecha = addDays(pascua, dias)
    fechas.add(iso(lunes ? siguienteLunes(fecha) : fecha))
  }
  cache.set(year, fechas)
  return fechas
}

/** ¿La fecha YYYY-MM-DD es festivo en Colombia? */
export function esFestivoColombia(fecha: string): boolean {
  const year = Number(fecha.slice(0, 4))
  if (!Number.isInteger(year) || year < 1583) return false
  return festivosSet(year).has(fecha.slice(0, 10))
}

/**
 * Recargo dominical y festivo legal (Ley 2466 de 2025, art. 26 que modifica el art. 179 del CST),
 * por fecha de vigencia. Ordenada de la más reciente a la más antigua; ajustar aquí si cambia la ley.
 * Antes del 1-jul-2025 rige el 75 % histórico.
 */
export const RECARGO_DOMINICAL_VIGENCIAS: ReadonlyArray<{ desde: string; porcentaje: number }> = [
  { desde: '2027-07-01', porcentaje: 100 },
  { desde: '2026-07-01', porcentaje: 90 },
  { desde: '2025-07-01', porcentaje: 80 },
]
export const RECARGO_DOMINICAL_HISTORICO = 75

/** Recargo dominical legal (%) aplicable a una fecha YYYY-MM-DD. */
export function recargoDominicalLegal(fecha: string): number {
  const dia = fecha.slice(0, 10)
  for (const v of RECARGO_DOMINICAL_VIGENCIAS) if (dia >= v.desde) return v.porcentaje
  return RECARGO_DOMINICAL_HISTORICO
}
