import { defineTemplate } from '../../../../core/email/templates.js'
import { html, safeUrl, type SafeHtml } from '../../../../core/email/html.js'
import { routeItems, totals, type SummaryLocation } from '../operation-summary.js'

export type OperationEmailData = {
  trackingCode: string
  operationType: string
  vehiclePlate?: string
  operatorName: string
  createdAt?: string
  completedAt?: string
  /** Punto de origen y punto final (o lugar) del registro. */
  locationName?: string
  isTransfer?: boolean
  origin?: SummaryLocation | null
  destination?: SummaryLocation | null
  photos: Array<{ driveUrl?: string; comment?: string; stepName?: string; mediaType?: 'image' | 'audio' | 'document'; fileName?: string; mimeType?: string }>
  products: Array<{
    productCode: string
    labelData?: { descripcion?: string }
    photos: Array<{ driveUrl?: string; comment?: string }>
  }>
}

export type OperationReportParams = OperationEmailData & {
  /** Adjuntos que no caben como archivo: se muestran como enlace. */
  attachmentLinks: Array<{ name: string; url: string }>
}

const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : '')
const oneLine = (s: unknown) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim()

/** Asunto de una sola línea y ≤ 200 caracteres (los saltos del dato se cambian por espacios). */
export function operationSubject(op: Pick<OperationEmailData, 'trackingCode' | 'operationType' | 'vehiclePlate'>): string {
  const s = `Registro ${oneLine(op.trackingCode)} — ${oneLine(op.operationType)}${op.vehiclePlate ? ` · ${oneLine(op.vehiclePlate)}` : ''}`
  return s.slice(0, 200)
}

const hasUrl = (p: { driveUrl?: string }) => safeUrl(p.driveUrl) !== null

function body(op: OperationReportParams): SafeHtml {
  const route = routeItems({ ...op, lineaBlanca: op.products })
  const tot = totals({ ...op, lineaBlanca: op.products })
  const items = (op.photos ?? []).filter(hasUrl)

  const photoCards = items
    .filter((p) => !p.mediaType || p.mediaType === 'image')
    .map((p) => {
      const caption = (p.comment ?? p.stepName ?? '').trim()
      return html`<div style="margin-bottom:12px"><img src="${safeUrl(p.driveUrl)}" alt="foto" style="max-width:100%;border-radius:8px" />${caption ? html`<p style="margin:4px 0 0;font-size:13px;color:#555">${caption}</p>` : ''}</div>`
    })

  const fileRows = [
    ...items
      .filter((p) => p.mediaType === 'audio' || p.mediaType === 'document')
      .map((p) => {
        const icon = p.mediaType === 'audio' ? '🎤' : '📄'
        const name = p.fileName || (p.comment ?? '').trim() || (p.mediaType === 'audio' ? 'Audio' : 'Documento')
        return html`<li style="margin:4px 0"><a href="${safeUrl(p.driveUrl)}" style="color:#4f46e5;text-decoration:none">${icon} ${name}</a></li>`
      }),
    ...op.attachmentLinks
      .filter((l) => safeUrl(l.url))
      .map((l) => html`<li style="margin:4px 0"><a href="${safeUrl(l.url)}" style="color:#4f46e5;text-decoration:none">📎 ${l.name}</a> <span style="color:#777">(archivo grande: descárgalo desde el enlace)</span></li>`),
  ]

  const productCards = (op.products ?? [])
    .map((prod) => {
      const sendable = (prod.photos ?? []).filter(hasUrl)
      if (sendable.length === 0) return null
      const obsList = [...new Set(sendable.map((p) => (p.comment ?? '').trim()).filter(Boolean))]
      return html`<div style="margin-bottom:16px;padding:12px;background:#f9f9f9;border-radius:8px"><h4 style="margin:0 0 4px">📦 ${prod.productCode}</h4>${prod.labelData?.descripcion ? html`<p style="margin:2px 0;font-size:13px;color:#666">${prod.labelData.descripcion}</p>` : ''}${obsList.length ? html`<p style="margin:4px 0;font-size:13px;color:#555">📝 ${obsList.join(' · ')}</p>` : ''}<div>${sendable.map((p) => html`<img src="${safeUrl(p.driveUrl)}" alt="${prod.productCode}" style="max-width:48%;border-radius:8px;margin:2px" />`)}</div></div>`
    })
    .filter((x): x is SafeHtml => x !== null)

  const fin = op.completedAt ? fmt(op.completedAt) : ''
  return html`<h2 style="border-bottom:2px solid #4f46e5;padding-bottom:8px">📋 Registro ${op.trackingCode}</h2>
<p style="margin:4px 0"><strong>Tipo:</strong> ${op.operationType}${op.vehiclePlate ? ` · ${op.vehiclePlate}` : ''}</p>
<p style="margin:4px 0"><strong>Operador:</strong> ${op.operatorName}</p>
${route.map((i) => html`<p style="margin:4px 0"><strong>${i.label}:</strong> ${i.value}</p>`)}
<p style="margin:4px 0"><strong>Inicio:</strong> ${fmt(op.createdAt)}${fin ? html` &nbsp; <strong>Finalizado:</strong> ${fin}` : ''}</p>
<p style="margin:4px 0"><strong>Fotos:</strong> ${tot.photos} &nbsp; <strong>Productos:</strong> ${(op.products ?? []).length}</p>
${photoCards.length ? html`<hr/><h3>Fotos generales</h3>${photoCards}` : ''}
${productCards.length ? html`<hr/><h3>Productos</h3>${productCards}` : ''}
${fileRows.length ? html`<hr/><h3>Adjuntos</h3><ul style="padding-left:18px;margin:6px 0">${fileRows}</ul>` : ''}`
}

function text(op: OperationReportParams): string {
  const route = routeItems({ ...op, lineaBlanca: op.products }).map((i) => `${i.label}: ${i.value}`)
  const tot = totals({ ...op, lineaBlanca: op.products })
  const lines = [
    `Registro ${op.trackingCode}`,
    `Tipo: ${op.operationType}${op.vehiclePlate ? ` · ${op.vehiclePlate}` : ''}`,
    `Operador: ${op.operatorName}`,
    ...route,
    `Inicio: ${fmt(op.createdAt)}${op.completedAt ? `   Finalizado: ${fmt(op.completedAt)}` : ''}`,
    `Fotos: ${tot.photos}   Productos: ${(op.products ?? []).length}`,
  ]
  if (op.attachmentLinks.length) {
    lines.push('', 'Adjuntos (descárgalos desde el enlace):', ...op.attachmentLinks.map((l) => `- ${l.name}: ${l.url}`))
  }
  return lines.join('\n')
}

export const operationReportTemplate = defineTemplate<OperationReportParams>({
  id: 'tracer.operation-report',
  subject: operationSubject,
  title: (p) => `Registro ${oneLine(p.trackingCode)}`,
  html: body,
  text,
  footer: 'Enviado desde Klock Tracer',
})
