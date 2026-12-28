/**
 * Búsqueda de un dato en TODAS las tablas de la DATA de la empresa.
 * Dice exactamente dónde está: tabla, fila (como en Excel: la 1 es el
 * encabezado) y columna, y si la celda es igual al dato o solo lo contiene.
 */
export type SheetForSearch = { id: string; sheetName: string; columns?: string[]; rows?: string[][]; primary?: boolean }

export type CellHit = { columnIndex: number; column: string; value: string; exact: boolean }
export type RowHit = {
  sheetId: string
  sheetName: string
  /** Índice en `rows` (0 = primera fila de datos). */
  rowIndex: number
  /** Fila como en la hoja de cálculo (encabezado = 1). */
  sheetRow: number
  score: number
  cells: CellHit[]
  data: Record<string, string>
}
export type SheetSummary = { sheetId: string; sheetName: string; matches: number; primary: boolean }

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase()

/** Quita el carácter de control final de Code 39 (p. ej. "ABC123*" o "ABC123+"). */
function variants(q: string): string[] {
  const n = norm(q)
  const out = new Set([n])
  if (/[*+]$/.test(n)) out.add(n.slice(0, -1))
  return [...out].filter(Boolean)
}

export function searchAllSheets(sheets: SheetForSearch[], q: string, opts: { limit?: number; perSheet?: number } = {}) {
  const needles = variants(q)
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const perSheet = Math.min(Math.max(opts.perSheet ?? 20, 1), 100)
  const hits: RowHit[] = []
  const summary: SheetSummary[] = []
  if (!needles.length) return { results: hits, sheets: summary, total: 0 }
  let total = 0
  for (const sh of sheets) {
    const headers = sh.columns ?? []
    const rows = sh.rows ?? []
    const local: RowHit[] = []
    let matches = 0
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] ?? []
      const cells: CellHit[] = []
      for (let c = 0; c < row.length; c++) {
        const v = norm(row[c])
        if (!v) continue
        const exact = needles.some((n) => v === n)
        if (exact || needles.some((n) => v.includes(n))) {
          cells.push({ columnIndex: c, column: headers[c] || `Columna ${c + 1}`, value: String(row[c] ?? ''), exact })
        }
      }
      if (!cells.length) continue
      matches++
      // Exacto en la primera columna (suele ser el código) → exacto en otra → parcial.
      const score = cells.some((x) => x.exact && x.columnIndex === 0) ? 0 : cells.some((x) => x.exact) ? 1 : 2
      if (local.length < perSheet || score < 2) {
        const data: Record<string, string> = {}
        headers.forEach((h, idx) => { data[h || `Columna ${idx + 1}`] = String(row[idx] ?? '') })
        local.push({ sheetId: sh.id, sheetName: sh.sheetName, rowIndex: i, sheetRow: i + 2, score, cells, data })
      }
    }
    total += matches
    if (matches) summary.push({ sheetId: sh.id, sheetName: sh.sheetName, matches, primary: sh.primary === true })
    hits.push(...local.sort((a, b) => a.score - b.score || a.rowIndex - b.rowIndex).slice(0, perSheet))
  }
  const primaryIds = new Set(sheets.filter((s) => s.primary).map((s) => s.id))
  hits.sort((a, b) => a.score - b.score || Number(primaryIds.has(b.sheetId)) - Number(primaryIds.has(a.sheetId)) || a.rowIndex - b.rowIndex)
  summary.sort((a, b) => Number(b.primary) - Number(a.primary) || b.matches - a.matches)
  return { results: hits.slice(0, limit), sheets: summary, total }
}
