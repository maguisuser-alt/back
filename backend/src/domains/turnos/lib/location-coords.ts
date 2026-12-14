/**
 * Coordenadas de una sede elegidas en el mapa (Configuración → Sedes). Funciones puras.
 * Se guardan como texto (igual que las que salen del enlace de Google Maps) con hasta 7 decimales (~1 cm).
 */
export type Coords = { latitud: string; longitud: string }

const toNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim().replace(',', '.'))
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * `undefined` → no llegaron (el cliente usa el enlace de Google Maps).
 * `null` → llegaron pero no son válidas (latitud −90…90, longitud −180…180, no ambas 0).
 */
export function parseCoords(latitud: unknown, longitud: unknown): Coords | null | undefined {
  if ((latitud === undefined || latitud === null || latitud === '') && (longitud === undefined || longitud === null || longitud === '')) return undefined
  const lat = toNumber(latitud)
  const lng = toNumber(longitud)
  if (lat === null || lng === null) return null
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
  // 0,0 es el valor de un mapa sin punto elegido: no es una sede real.
  if (lat === 0 && lng === 0) return null
  const fmt = (n: number) => String(Math.round(n * 1e7) / 1e7)
  return { latitud: fmt(lat), longitud: fmt(lng) }
}

/** Radio permitido en metros: entero entre 10 y 5000; vacío → undefined (el servidor usa 50 m por defecto). */
export function parseRadius(v: unknown): string | undefined | null {
  if (v === undefined || v === null || v === '') return undefined
  const n = toNumber(v)
  if (n === null || n < 10 || n > 5000) return null
  return String(Math.round(n))
}
