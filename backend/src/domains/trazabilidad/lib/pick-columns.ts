/**
 * Deja solo las columnas elegidas al importar un documento, EN EL ORDEN en que
 * vienen en `columns` (así el usuario puede cambiar su posición). Son índices
 * 0-based; si falta, no es un arreglo o no queda ningún índice válido, la
 * tabla se devuelve completa.
 */
export function pickColumns(
  table: { headers: string[]; rows: string[][] },
  columns: unknown,
): { headers: string[]; rows: string[][] } {
  if (!Array.isArray(columns)) return table
  const width = table.headers.length
  const keep = [...new Set(columns)]
    .filter((c): c is number => Number.isInteger(c) && (c as number) >= 0 && (c as number) < width)
  if (keep.length === 0 || (keep.length === width && keep.every((c, i) => c === i))) return table
  return {
    headers: keep.map((c) => table.headers[c]),
    rows: table.rows.map((r) => keep.map((c) => r[c] ?? '')),
  }
}
