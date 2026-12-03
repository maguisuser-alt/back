/**
 * Textos del envío de un registro por WhatsApp (lógica pura, sin red).
 *
 * Orden del envío:
 *  1. Encabezado con TODOS los datos del registro (y el índice de productos).
 *  2. Fotos generales / notas.
 *  3. Por producto: álbum con el texto "📦 1/4 · CÓDIGO" + descripción.
 * Sin mensaje de cierre en el chat: lo que faltó se avisa en la app.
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

/** Lo que faltó enviar (se informa en la app, no en el chat). */
export interface Shortfall { label: string; missing: number }

/** Tipo de cada elemento de las fotos generales, ya clasificado por la ruta. */
export type GeneralKind = 'note' | 'audio' | 'document' | 'image' | 'skip'
export interface GeneralItem { kind: GeneralKind; groupId?: string; comment?: string }

/** Tramo del envío de las fotos generales, en el orden del registro. */
export type GeneralSegment =
  | { kind: 'note' | 'audio' | 'document'; index: number }
  | { kind: 'photos'; indices: number[]; caption?: string }

/** Máximo de fotos por álbum (WhatsApp muestra bien hasta ~10 por cuadrícula). */
export const MAX_ALBUM = 10

/**
 * Agrupa las fotos generales para mandar MENOS mensajes:
 *  - Las tomadas juntas (mismo groupId) van en un álbum con el comentario de la primera.
 *  - Las sueltas SIN comentario seguidas también van juntas en un álbum (antes
 *    salía una por una con pausa: era lo más lento del envío).
 *  - Una suelta CON comentario va sola, con su comentario como texto.
 *  - Notas, audios y documentos cortan el álbum para respetar el orden.
 */
export function groupGeneralItems(items: GeneralItem[], maxAlbum = MAX_ALBUM): GeneralSegment[] {
  const out: GeneralSegment[] = []
  let loose: number[] = []
  const flushLoose = () => {
    for (let i = 0; i < loose.length; i += maxAlbum) out.push({ kind: 'photos', indices: loose.slice(i, i + maxAlbum) })
    loose = []
  }
  let i = 0
  while (i < items.length) {
    const it = items[i]
    if (it.kind === 'skip') { i++; continue }
    if (it.kind !== 'image') { flushLoose(); out.push({ kind: it.kind, index: i }); i++; continue }
    const comment = (it.comment ?? '').trim()
    if (it.groupId) {
      const idx = [i]
      let j = i + 1
      while (j < items.length && items[j].kind === 'image' && items[j].groupId === it.groupId) { idx.push(j); j++ }
      if (idx.length > 1) {
        flushLoose()
        for (let k = 0; k < idx.length; k += maxAlbum) {
          out.push({ kind: 'photos', indices: idx.slice(k, k + maxAlbum), ...(k === 0 && comment ? { caption: comment } : {}) })
        }
        i = j
        continue
      }
    }
    if (comment) { flushLoose(); out.push({ kind: 'photos', indices: [i], caption: comment }) } else loose.push(i)
    i++
  }
  flushLoose()
  return out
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
