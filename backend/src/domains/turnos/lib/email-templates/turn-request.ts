/**
 * Correos de la solicitud de turno (firmados como Klock).
 *  - turnRequestTemplate:        al trabajador, con el botón "Responder" (enlace público).
 *  - turnRequestUpdateTemplate:  al supervisor que envió la solicitud (rechazo, vencimiento, ayuda).
 * Datos mínimos (Ley 1581): primer nombre, fecha, hora, sede y empresa. Sin documento ni teléfono.
 */
import { defineTemplate } from '../../../../core/email/templates.js'
import { html, safeUrl } from '../../../../core/email/html.js'

export interface TurnRequestEmailParams {
  /** Solo el primer nombre. */
  nombre: string
  fecha: string          // texto legible, p. ej. "sábado 13 de diciembre"
  hora: string           // "11:00 - 19:00"
  sede: string
  empresa?: string
  /** Enlace público; sin él el correo solo informa. */
  url?: string | null
  /** Fecha límite legible en la zona de la empresa. */
  limite: string
  recordatorio?: boolean
  /** Texto libre del supervisor (ya sin placeholders). */
  mensaje?: string
}

export const turnRequestTemplate = defineTemplate<TurnRequestEmailParams>({
  id: 'turnos.turn-request',
  subject: (p) => `${p.recordatorio ? 'Recordatorio: ' : ''}Turno del ${p.fecha} en ${p.sede}: confirma tu asistencia`.replace(/[\r\n]+/g, ' ').slice(0, 200),
  title: () => 'Confirma tu asistencia',
  html: (p) => {
    const url = safeUrl(p.url)
    return html`<h2 style="margin:0 0 12px">${p.recordatorio ? 'Recordatorio: ' : ''}Confirma tu asistencia</h2>
<p>Hola ${p.nombre},</p>
<p>${p.empresa ? html`<strong>${p.empresa}</strong> te asignó` : 'Te asignaron'} un turno y necesita saber si podrás asistir.</p>
<p style="margin:4px 0"><strong>Fecha:</strong> ${p.fecha}</p>
<p style="margin:4px 0"><strong>Horario:</strong> ${p.hora}</p>
<p style="margin:4px 0"><strong>Sede:</strong> ${p.sede}</p>
${p.mensaje ? html`<p style="margin:12px 0;white-space:pre-line">${p.mensaje}</p>` : ''}
${url ? html`<p style="margin:20px 0"><a href="${url}" style="background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:bold;display:inline-block">Responder</a></p>` : ''}
<p style="margin:4px 0;color:#555">Responde antes de: ${p.limite}</p>`
  },
  text: (p) => [
    `${p.recordatorio ? 'Recordatorio: ' : ''}Confirma tu asistencia`,
    `Hola ${p.nombre},`,
    `${p.empresa ? `${p.empresa} te asignó` : 'Te asignaron'} un turno y necesita saber si podrás asistir.`,
    `Fecha: ${p.fecha}`,
    `Horario: ${p.hora}`,
    `Sede: ${p.sede}`,
    ...(p.mensaje ? ['', p.mensaje] : []),
    ...(safeUrl(p.url) ? ['', `Responder: ${p.url}`] : []),
    `Responde antes de: ${p.limite}`,
  ].join('\n'),
})

export interface TurnRequestUpdateParams {
  kind: 'rechazada' | 'vencida' | 'ayuda'
  /** Nombre del trabajador (para el supervisor, que ya lo conoce). */
  trabajador: string
  fecha: string
  hora: string
  sede: string
  motivo?: string
}

const KIND_TITLE: Record<TurnRequestUpdateParams['kind'], string> = {
  rechazada: 'rechazó el turno',
  vencida: 'no respondió a tiempo la solicitud de turno',
  ayuda: 'pidió ayuda con su turno',
}

export const turnRequestUpdateTemplate = defineTemplate<TurnRequestUpdateParams>({
  id: 'turnos.turn-request-update',
  subject: (p) => `${p.trabajador} ${KIND_TITLE[p.kind]} del ${p.fecha}`.replace(/[\r\n]+/g, ' ').slice(0, 200),
  title: () => 'Respuesta a una solicitud de turno',
  html: (p) => html`<h2 style="margin:0 0 12px">${p.trabajador} ${KIND_TITLE[p.kind]}</h2>
<p style="margin:4px 0"><strong>Fecha:</strong> ${p.fecha}</p>
<p style="margin:4px 0"><strong>Horario:</strong> ${p.hora}</p>
<p style="margin:4px 0"><strong>Sede:</strong> ${p.sede}</p>
${p.motivo ? html`<p style="margin:4px 0"><strong>Motivo:</strong> ${p.motivo}</p>` : ''}
<p style="margin:16px 0 0">Revisa el tablero de solicitudes en Klock para reasignar o reenviar.</p>`,
  text: (p) => [
    `${p.trabajador} ${KIND_TITLE[p.kind]}`,
    `Fecha: ${p.fecha}`,
    `Horario: ${p.hora}`,
    `Sede: ${p.sede}`,
    ...(p.motivo ? [`Motivo: ${p.motivo}`] : []),
    '',
    'Revisa el tablero de solicitudes en Klock para reasignar o reenviar.',
  ].join('\n'),
})
