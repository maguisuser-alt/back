import { randomUUID } from 'node:crypto'
import { maskEmail } from '../errors.js'
import { PROVIDER_CAPABILITIES } from '../config.js'
import type { EmailProviderAdapter, NormalizedEmail } from '../types.js'

/** Modo prueba local: imprime el correo en consola (destinatarios enmascarados) sin enviar nada. */
export function createConsoleAdapter(opts: { log?: (line: string) => void } = {}): EmailProviderAdapter {
  const log = opts.log ?? ((l: string) => console.info(l))
  return {
    name: 'console',
    capabilities: PROVIDER_CAPABILITIES.console,
    async send(msg: NormalizedEmail) {
      const id = `console-${randomUUID()}`
      const to = msg.to.map((a) => maskEmail(a.email)).join(',')
      const size = msg.attachments.reduce((s, a) => s + a.content.length, 0)
      log(
        `[email:console] id=${id} from=${maskEmail(msg.from.email)} to=${to} cc=${msg.cc.length} bcc=${msg.bcc.length}` +
        ` subject="${msg.subject}" att=${msg.attachments.length}(${size}B) tags=${JSON.stringify(msg.tags)}\n` +
        `  texto: ${msg.text.slice(0, 500).replace(/\n/g, '\n         ')}`,
      )
      return { messageId: id }
    },
  }
}
