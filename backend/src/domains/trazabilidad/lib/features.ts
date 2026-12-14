/**
 * Definición y lectura de las funciones (feature flags) de trazabilidad.
 * Compartido entre `routes/settings.ts` y `routes/mfe.ts` para que el valor
 * efectivo y el mapa `allowedFeatures` sean idénticos en ambos contratos.
 */

/** Claves de funciones de trazabilidad que el root puede permitir/denegar. */
export const FEATURE_KEYS = [
  'sheetsEnabled', 'activityLog', 'sendEmail', 'whatsappTrazabilidad', 'whatsappUnified',
  'whatsappAudio', 'whatsappCatalog', 'whatsappDocument', 'markerEditor', 'registrarActividad',
  // Acciones del menú "+" del registro, activables/desactivables por empresa.
  'addProduct', 'selectImage', 'pasteImage',
  // Escáner de códigos (cámara lectora, gatillo SCAN de PDA, lectores USB/BT).
  'scannerEnabled',
  // Lugares/ubicaciones: identificar dónde se hace la operación y ubicar productos.
  'locationsEnabled',
  // Marca de agua en fotos.
  'watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation',
  // Documentos (hijas de sheetsEnabled): subir a la base de datos y descargar/enviar documentos.
  'dataImport', 'dataExport', 'dataWhatsapp',
  // Enviar registros por WhatsApp (hija de whatsappTrazabilidad, la cuenta de WhatsApp de la empresa):
  // se puede quitar por cargo. Va después de su padre: readAllowed la hereda en orden.
  'sendWhatsapp',
  // Enviar registros por correo (botón "Correo"): encendido por defecto; el root lo puede apagar y cada cargo también.
  // Distinto de sendEmail, que es el envío AUTOMÁTICO al terminar.
  'sendCorreo',
] as const
export type FeatureKey = typeof FEATURE_KEYS[number]

/** Límite por defecto de tipos de operación personalizados (0 = sin límite). */
export const DEFAULT_OPERATION_TYPES_LIMIT = 0

/** Presencia de la integración de turnos a nivel de despliegue. */
export const TURNOS_API_URL = (process.env.TURNOS_API_URL || '').replace(/\/$/, '')

/**
 * Devuelve el mapa de funciones PERMITIDAS por el root. El panel root es la
 * autoridad: una función solo está permitida si el root la activó. Por defecto
 * (sin configurar o clave ausente) NO se permite.
 */
/** Acciones base del registro: permitidas por defecto (default-on). Solo se
 *  consideran denegadas si el ROOT las apaga explícitamente (=== false). */
export const DEFAULT_ON_KEYS: readonly FeatureKey[] = [
  'addProduct', 'selectImage', 'pasteImage', 'locationsEnabled',
  // Encendido por defecto: las empresas que ya usan el escáner no lo pierden.
  'scannerEnabled',
  'watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation',
  'sendCorreo',
]

/** Función padre de cada función hija: un hijo solo está disponible si su padre lo está. */
export const FEATURE_PARENT: Readonly<Partial<Record<FeatureKey, FeatureKey>>> = {
  watermarkDate: 'watermark', watermarkTime: 'watermark', watermarkLocation: 'watermark',
  whatsappAudio: 'whatsappUnified', whatsappCatalog: 'whatsappUnified', whatsappDocument: 'whatsappUnified',
  dataImport: 'sheetsEnabled', dataExport: 'sheetsEnabled', dataWhatsapp: 'sheetsEnabled',
  sendWhatsapp: 'whatsappTrazabilidad',
}

/**
 * Claves que toman el valor de su padre mientras no tengan valor propio (sin migración: las empresas existentes
 * conservan lo que tenían con sheetsEnabled).
 */
export const INHERITING_KEYS: readonly FeatureKey[] = ['dataImport', 'dataExport', 'dataWhatsapp', 'sendWhatsapp']

/** Apaga los hijos cuyo padre está apagado (en cascada, de arriba hacia abajo). No muta la entrada. */
export function cascadeParents(values: Record<FeatureKey, boolean>): Record<FeatureKey, boolean> {
  const out = { ...values }
  for (const k of FEATURE_KEYS) {
    const parent = FEATURE_PARENT[k]
    if (parent && out[parent] !== true) out[k] = false
  }
  return out
}

export function readAllowed(doc: Record<string, unknown> | null): Record<FeatureKey, boolean> {
  const stored = (doc?.allowedFeatures ?? null) as Record<string, unknown> | null
  const out = {} as Record<FeatureKey, boolean>
  for (const k of FEATURE_KEYS) {
    if (INHERITING_KEYS.includes(k)) {
      // Sin valor propio en allowedFeatures: hereda lo permitido del padre (sheetsEnabled).
      const own = stored ? stored[k] : undefined
      out[k] = typeof own === 'boolean' ? own : out[FEATURE_PARENT[k] as FeatureKey] === true
    } else if (DEFAULT_ON_KEYS.includes(k)) {
      // default-on: true salvo que esté explícitamente en false.
      out[k] = stored ? stored[k] !== false : true
    } else {
      // default-off: true solo si el ROOT lo activó explícitamente.
      out[k] = stored ? stored[k] === true : false
    }
  }
  return out
}

/** Límite efectivo de tipos de operación de un documento de company_settings. */
export function readOperationTypesLimit(doc: Record<string, unknown> | null): number {
  return typeof doc?.operationTypesLimit === 'number' ? doc.operationTypesLimit : DEFAULT_OPERATION_TYPES_LIMIT
}

/** Estado EFECTIVO del vínculo con turnos: permitido por el root Y con URL. */
export function turnosLinked(allowed: Record<FeatureKey, boolean>): boolean {
  return allowed.whatsappUnified === true && Boolean(TURNOS_API_URL)
}
