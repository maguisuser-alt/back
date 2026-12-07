import { html, layout, type SafeHtml } from './html.js'
import type { EmailCategory } from './types.js'

export interface RenderedEmail { subject: string; html: string; text: string }

export const EMAIL_FOOTER = 'Enviado automáticamente por Ommex. No respondas a este correo si no hay un Responder a configurado.'

/** Define una plantilla con versión de texto obligatoria y layout común. */
export function defineTemplate<P>(t: {
  id: EmailCategory
  subject: (p: P) => string
  html: (p: P) => SafeHtml
  text: (p: P) => string
  title?: (p: P) => string
  footer?: string
}): (p: P) => RenderedEmail {
  return (p: P) => {
    const subject = t.subject(p)
    return {
      subject,
      html: layout({ title: t.title ? t.title(p) : subject, body: t.html(p), footer: t.footer ?? EMAIL_FOOTER }),
      text: `${t.text(p)}\n\n--\n${t.footer ?? EMAIL_FOOTER}`,
    }
  }
}

export interface SystemTestParams {
  provider: string
  serverRole: 'principal' | 'relay'
  sentAtIso: string
  note?: string
}

export const systemTestTemplate = defineTemplate<SystemTestParams>({
  id: 'system.test',
  subject: () => 'Correo de prueba de Ommex',
  html: (p) => html`<h2 style="margin:0 0 12px">Correo de prueba</h2>
<p>Si lees esto, el envío de correo del servidor funciona.</p>
<p style="margin:4px 0"><strong>Proveedor:</strong> ${p.provider}</p>
<p style="margin:4px 0"><strong>Servidor:</strong> ${p.serverRole}</p>
<p style="margin:4px 0"><strong>Enviado:</strong> ${p.sentAtIso}</p>
${p.note ? html`<p style="margin:4px 0"><strong>Nota:</strong> ${p.note}</p>` : ''}`,
  text: (p) => `Correo de prueba de Ommex\nSi lees esto, el envío de correo del servidor funciona.\nProveedor: ${p.provider}\nServidor: ${p.serverRole}\nEnviado: ${p.sentAtIso}${p.note ? `\nNota: ${p.note}` : ''}`,
})
