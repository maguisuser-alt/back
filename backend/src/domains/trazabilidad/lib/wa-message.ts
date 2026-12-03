/**
 * Textos del envío de un registro por WhatsApp (lógica pura, sin red).
 *
 * Orden del envío:
 *  1. Encabezado con TODOS los datos del registro (y el índice de productos).
 *  2. Fotos generales / notas.
 *  3. Por producto: álbum con el texto "📦 1/4 · CÓDIGO" + descripción.
 *  4. Cierre: "✅ Fin del registro" con el conteo, y aviso si faltó algo.
 */

const DEFAULT_TYPE_LABELS: Record<string, string> = {
  PRODUCTOS_ENTRANTES: 'Operación entrante',
  PRODUCTOS_SALIENTES: 'Operación saliente',
  ACTIVIDAD: 'Actividad',
}

/** Nombre legible del tipo: el configurado por la empresa, el de fábrica o el id "humanizado". */
export function typeLabel(type: string | undefined, custom: Array<{ id?: string; label?: string }> = []): string {
  const t = String(type ?? '').trim()
  if (!t) return ''
  const c = custom.find((x) => x?.id === t && String(x.label ?? '').trim())
  if (c) return String(c.label).trim()
  if (DEFAULT_TYPE_LABELS[t]) return DEFAULT_TYPE_LABELS[t]
  const words = t.replace(/[_-]+/g, ' ').trim().toLowerCase()
  return words ? words[0].toUpperCase() + words.slice(1) : t
}

export interface HeaderInput {
  trackingCode: string
  type?: string
  plate?: string
  operator?: string
  route?: string
  start?: string
  end?: string
  totals?: string
  products?: Array<{ code: string; desc?: string; photos: number }>
}

/** Campos elegidos por el usuario ('tipo','placa','operador','ruta','fecha','totales'); null = todos. */
export function buildHeader(h: HeaderInput, fields: string[] | null): string {
  const inc = (f: string) => !fields || fields.includes(f)
  const lines: string[] = [`📋 *REGISTRO ${h.trackingCode}*`]
  const first = [inc('tipo') ? h.type : '', inc('placa') && h.plate ? `🚚 ${h.plate}` : ''].filter(Boolean).join(' · ')
  if (first) lines.push(first)
  const data: string[] = []
  if (inc('operador') && h.operator) data.push(`👤 Operador: ${h.operator}`)
  if (inc('ruta') && h.route) data.push(h.route)
  if (inc('fecha') && h.start) data.push(h.end ? `🕒 Inicio: ${h.start}\n✅ Finalizado: ${h.end}` : `🕒 ${h.start}`)
  if (inc('totales') && h.totals) data.push(h.totals)
  if (data.length) lines.push('', ...data)
  // Índice de productos: se sabe qué viene antes de que lleguen las fotos.
  const prods = h.products ?? []
  if (prods.length) {
    lines.push('', `*Productos (${prods.length})*`)
    prods.slice(0, 40).forEach((p, i) => {
      const d = (p.desc ?? '').split('\n')[0].trim()
      lines.push(`${i + 1}. ${p.code}${d ? ` — ${d.slice(0, 70)}` : ''}${p.photos ? ` (${p.photos} 📷)` : ''}`)
    })
    if (prods.length > 40) lines.push(`… y ${prods.length - 40} más`)
  }
  // Sin campos elegidos: al menos el operador, para que no quede solo el código.
  if (lines.length === 1 && h.operator) lines.push(`👤 ${h.operator}`)
  return lines.join('\n')
}

/** Texto del álbum de un producto: "📦 1/4 · *CÓDIGO*" + descripción + observaciones. */
export function productCaption(p: { code: string; desc?: string; notes?: string[] }, index: number, total: number): string {
  const head = total > 1 ? `📦 ${index + 1}/${total} · *${p.code}*` : `📦 *${p.code}*`
  const desc = (p.desc ?? '').trim()
  const notes = [...new Set((p.notes ?? []).map((n) => n.trim()).filter(Boolean))]
  return [head, desc, notes.length ? `📝 ${notes.join(' · ')}` : ''].filter(Boolean).join('\n')
}

export interface Shortfall { label: string; missing: number }

/** Mensaje final: confirma el fin y avisa qué faltó (para reenviar solo eso). */
export function buildClosing(trackingCode: string, photosSent: number, photosTotal: number, shortfalls: Shortfall[]): string {
  const lines = [`✅ *Fin del registro ${trackingCode}*`, `📷 ${photosSent} de ${photosTotal} foto(s) enviada(s)`]
  const real = shortfalls.filter((s) => s.missing > 0)
  if (real.length) {
    lines.push('', '⚠️ No se pudieron enviar:')
    real.slice(0, 20).forEach((s) => lines.push(`• ${s.label}: ${s.missing} foto(s)`))
    lines.push('Vuelve a enviar ese producto desde la app.')
  }
  return lines.join('\n')
}

/** Ejecuta tareas con un máximo de `limit` a la vez, conservando el orden del resultado. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}
