/** Correo con una tabla de la Base de datos (completa o filtrada) en Excel adjunto. */
import { defineTemplate, html } from '../../../../core/email/index.js'

export interface TableExportParams {
  sheetName: string
  /** "Todo", "Filtrados", "Marcados", "Pendientes". */
  modeLabel: string
  rowCount: number
  fileName: string
  /** Filtros aplicados, uno por línea ("Bodega: norte"). */
  filters: string[]
  sentBy?: string
  note?: string
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim()

export const tableExportTemplate = defineTemplate<TableExportParams>({
  id: 'tracer.table-export',
  subject: (p) => `Tabla ${oneLine(p.sheetName)}${p.modeLabel !== 'Todo' ? ` (${oneLine(p.modeLabel).toLowerCase()})` : ''} · ${p.rowCount} fila(s)`,
  title: (p) => `Tabla ${oneLine(p.sheetName)}`,
  html: (p) => html`<h2 style="margin:0 0 12px">${p.sheetName}</h2>
<p style="margin:4px 0">Adjuntamos el archivo <strong>${p.fileName}</strong> con <strong>${p.rowCount}</strong> fila(s)${p.modeLabel !== 'Todo' ? html` (${p.modeLabel.toLowerCase()})` : ''}.</p>
${p.filters.length ? html`<p style="margin:12px 0 4px"><strong>Filtros aplicados:</strong></p><ul style="margin:0 0 8px;padding-left:20px">${p.filters.map((f) => html`<li>${f}</li>`)}</ul>` : ''}
${p.note ? html`<p style="margin:12px 0;padding:8px 12px;background:#f4f4f7;border-radius:6px">${p.note}</p>` : ''}
${p.sentBy ? html`<p style="margin:12px 0 0;color:#666">Enviado por ${p.sentBy}</p>` : ''}`,
  text: (p) => [
    `Tabla: ${oneLine(p.sheetName)}`,
    `Archivo: ${p.fileName} · ${p.rowCount} fila(s)${p.modeLabel !== 'Todo' ? ` (${p.modeLabel.toLowerCase()})` : ''}`,
    ...(p.filters.length ? ['', 'Filtros aplicados:', ...p.filters.map((f) => `- ${oneLine(f)}`)] : []),
    ...(p.note ? ['', oneLine(p.note)] : []),
    ...(p.sentBy ? ['', `Enviado por ${oneLine(p.sentBy)}`] : []),
  ].join('\n'),
  footer: 'Enviado desde Klock Tracer',
})
