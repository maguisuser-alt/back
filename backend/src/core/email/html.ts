/** Utilidades de HTML con escape automático para plantillas de correo. */

/** Marca: solo la producen html`` y raw(). */
export type SafeHtml = { readonly __html: string }

export function escapeHtml(s: unknown): string {
  if (s == null) return ''
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isSafe(v: unknown): v is SafeHtml {
  return typeof v === 'object' && v !== null && typeof (v as SafeHtml).__html === 'string'
}

function renderValue(v: unknown): string {
  if (v == null || v === false) return ''
  if (isSafe(v)) return v.__html
  if (Array.isArray(v)) return v.map(renderValue).join('')
  return escapeHtml(v)
}

/** Etiqueta de plantilla: todo valor interpolado se escapa salvo SafeHtml. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let out = strings[0] ?? ''
  for (let i = 0; i < values.length; i++) out += renderValue(values[i]) + (strings[i + 1] ?? '')
  return { __html: out }
}

/** SOLO para constantes del código, nunca datos. */
export function raw(trustedHtml: string): SafeHtml {
  return { __html: trustedHtml }
}

/** Solo http(s) absolutas, sin comillas, espacios ni <>. Si no, null. */
export function safeUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null
  const s = u.trim()
  if (!/^https?:\/\/[^\s"'<>`]+$/i.test(s)) return null
  try { new URL(s) } catch { return null }
  return s
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/** Quita etiquetas, convierte <br>/<p>/<li>/<h*> en saltos y decodifica entidades básicas. */
export function htmlToText(h: string): string {
  return h
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|tr|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n---\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Documento HTML completo: tabla de 600 px, estilos en línea, pie escapado. */
export function layout(p: { title: string; preheader?: string; body: SafeHtml; footer?: string }): string {
  return html`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${p.title}</title></head>
<body style="margin:0;padding:0;background:#f4f4f7">
${p.preheader ? html`<div style="display:none;max-height:0;overflow:hidden;color:transparent">${p.preheader}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f7"><tr><td align="center" style="padding:16px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px"><tr><td style="padding:20px;font-family:Arial,sans-serif;color:#222;font-size:14px">
${p.body}
${p.footer ? html`<hr/><p style="font-size:12px;color:#999;text-align:center">${p.footer}</p>` : ''}
</td></tr></table></td></tr></table></body></html>`.__html
}
