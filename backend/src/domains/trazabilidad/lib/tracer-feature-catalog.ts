/**
 * Funciones de Tracer por cargo (ADR 0015). Funciones PURAS: catálogo, validación del mapa
 * `Position.tracerFeatures` y cálculo del valor efectivo por usuario.
 *
 * Reglas:
 *  - Solo claves de ADMIN_TRACER_KEYS que el root permitió a la empresa (allowedFeatures).
 *  - Efectivo para un usuario (no admin/root, con cargo con `tracerFeatures`): `allowed[k] && cargo[k]`
 *    en las claves definidas en el cargo; las demás conservan el valor actual de la empresa.
 */
import { ADMIN_TRACER_KEYS, isAdminTracerKey, isRootOnlyTracerKey, type AdminTracerKey } from './tracer-features-admin.js'
import { DEFAULT_ON_KEYS, cascadeParents, type FeatureKey } from './features.js'

export type TracerFeatureCatalogEntry = {
  key: AdminTracerKey
  label: string
  description: string
  group: string
  /** Función padre (p. ej. watermarkDate → watermark). */
  parent?: AdminTracerKey
  /** Valor que se asume en un cargo que no define la clave en la UI: coincide con el valor por defecto de la empresa. */
  defaultValue: boolean
}

const META: Record<AdminTracerKey, Omit<TracerFeatureCatalogEntry, 'key' | 'defaultValue'>> = {
  scannerEnabled: { label: 'Escáner de códigos', description: 'Cámara lectora, gatillo de PDA y lectores USB/Bluetooth.', group: 'Registro' },
  addProduct: { label: 'Agregar producto', description: 'Permite agregar productos desde el menú "+" del registro.', group: 'Registro' },
  selectImage: { label: 'Seleccionar imagen', description: 'Permite elegir una imagen de la galería.', group: 'Registro' },
  pasteImage: { label: 'Pegar imagen', description: 'Permite pegar una imagen desde el portapapeles.', group: 'Registro' },
  markerEditor: { label: 'Editor de imágenes', description: 'Dibujar y marcar sobre las fotos.', group: 'Fotos' },
  watermark: { label: 'Marca de agua', description: 'Estampa datos sobre las fotos.', group: 'Fotos' },
  watermarkDate: { label: 'Fecha en la marca de agua', description: 'Incluye la fecha.', group: 'Fotos', parent: 'watermark' },
  watermarkTime: { label: 'Hora en la marca de agua', description: 'Incluye la hora.', group: 'Fotos', parent: 'watermark' },
  watermarkLocation: { label: 'Lugar en la marca de agua', description: 'Incluye el lugar.', group: 'Fotos', parent: 'watermark' },
  // Envío de registros: qué cargos pueden mandar un registro (fotos y datos) por WhatsApp o por correo.
  sendWhatsapp: { label: 'Enviar registros por WhatsApp', description: 'Enviar el registro (datos y fotos) a chats de WhatsApp desde el detalle y al terminar.', group: 'Envío de registros' },
  sendCorreo: { label: 'Enviar registros por correo', description: 'Botón "Correo" para enviar el registro (datos y fotos) por correo electrónico.', group: 'Envío de registros' },
  sendEmail: { label: 'Envío automático por correo', description: 'Al terminar un registro se envía solo al correo de la empresa.', group: 'Envíos automáticos' },
  activityLog: { label: 'Registro de actividad', description: 'Ver el historial de actividad.', group: 'Actividad' },
  registrarActividad: { label: 'Registrar actividad', description: 'Registrar actividades desde la app.', group: 'Actividad' },
  whatsappUnified: { label: 'WhatsApp unificado', description: 'Vínculo con WhatsApp de turnos.', group: 'WhatsApp' },
  whatsappAudio: { label: 'WhatsApp: audio', description: 'Mensajes de audio por WhatsApp.', group: 'WhatsApp', parent: 'whatsappUnified' },
  whatsappCatalog: { label: 'WhatsApp: catálogo', description: 'Catálogo por WhatsApp.', group: 'WhatsApp', parent: 'whatsappUnified' },
  whatsappDocument: { label: 'WhatsApp: documento', description: 'Documentos por WhatsApp.', group: 'WhatsApp', parent: 'whatsappUnified' },
  sheetsEnabled: { label: 'Base de datos (DATA)', description: 'Tablas de datos de la empresa y Google Sheets.', group: 'Integraciones' },
  dataImport: { label: 'Subir documentos a la base de datos', description: 'Importar archivos (Excel, CSV, PDF) a las tablas de DATA.', group: 'Documentos', parent: 'sheetsEnabled' },
  dataWhatsapp: { label: 'Enviar documentos por WhatsApp', description: 'Enviar Excel, CSV o PDF a WhatsApp desde las tablas y reportes.', group: 'Documentos', parent: 'sheetsEnabled' },
  dataExport: { label: 'Descargar documentos y reportes', description: 'Exportar tablas y reportes (Excel, CSV, PDF).', group: 'Documentos', parent: 'sheetsEnabled' },
}

/** Catálogo de las funciones que el root permitió (claves no permitidas no aparecen). */
export function tracerFeatureCatalog(allowed: Record<FeatureKey, boolean>): TracerFeatureCatalogEntry[] {
  // Un hijo solo sale si su padre está permitido (el panel root muestra los hijos bajo su padre).
  const visible = cascadeParents(allowed)
  return ADMIN_TRACER_KEYS.filter((k) => visible[k]).map((key) => ({
    // sendWhatsapp solo sale si el WhatsApp de la empresa está permitido, y entonces lo hereda encendido.
    key, ...META[key], defaultValue: DEFAULT_ON_KEYS.includes(key) || key === 'sendWhatsapp',
  }))
}

export type TracerFeaturesErrorCode = 'INVALID_FEATURE' | 'FEATURE_NOT_ALLOWED' | 'ROOT_ONLY_FEATURE'
export type TracerFeaturesResult =
  | { ok: true; value: Partial<Record<AdminTracerKey, boolean>> | null }
  | { ok: false; status: 400; code: TracerFeaturesErrorCode; message: string; details: Record<string, unknown> }

const fail = (code: TracerFeaturesErrorCode, message: string, details: Record<string, unknown> = {}): TracerFeaturesResult =>
  ({ ok: false, status: 400, code, message, details })

/** `null` → quitar la configuración del cargo (vuelve a lo de la empresa). `undefined` no se llama aquí. */
export function validateTracerFeatures(input: unknown, allowed: Record<FeatureKey, boolean>): TracerFeaturesResult {
  if (input === null) return { ok: true, value: null }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return fail('INVALID_FEATURE', '"tracerFeatures" debe ser un objeto función → verdadero/falso.', { field: 'tracerFeatures' })
  }
  const entries = Object.entries(input as Record<string, unknown>)
  const rootOnly = entries.filter(([k]) => isRootOnlyTracerKey(k)).map(([k]) => k.slice(0, 60))
  if (rootOnly.length) return fail('ROOT_ONLY_FEATURE', 'Estas funciones solo las cambia el administrador del sistema.', { keys: rootOnly })
  const unknown = entries.filter(([k]) => !isAdminTracerKey(k)).map(([k]) => k.slice(0, 60))
  if (unknown.length) return fail('INVALID_FEATURE', `Funciones desconocidas: ${unknown.join(', ')}.`, { keys: unknown })
  const notBool = entries.filter(([, v]) => typeof v !== 'boolean').map(([k]) => k)
  if (notBool.length) return fail('INVALID_FEATURE', 'Los valores deben ser verdadero o falso.', { keys: notBool })
  const visible = cascadeParents(allowed)
  const notAllowed = entries.filter(([k]) => !visible[k as AdminTracerKey]).map(([k]) => k)
  if (notAllowed.length) {
    return fail('FEATURE_NOT_ALLOWED', `Funciones no habilitadas para tu empresa: ${notAllowed.join(', ')}.`, { keys: notAllowed })
  }
  return { ok: true, value: Object.fromEntries(entries) as Partial<Record<AdminTracerKey, boolean>> }
}

/** Mapa del cargo tal como está guardado (descarta null, vacíos y valores no booleanos de documentos raros). */
export function readPositionFeatures(raw: unknown): Partial<Record<AdminTracerKey, boolean>> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Partial<Record<AdminTracerKey, boolean>> = {}
  for (const k of ADMIN_TRACER_KEYS) {
    const v = (raw as Record<string, unknown>)[k]
    if (typeof v === 'boolean') out[k] = v
  }
  return Object.keys(out).length ? out : null
}

/** Valor efectivo para un usuario: claves definidas en el cargo → `allowed && cargo`; el resto, el de la empresa. */
export function applyPositionFeatures(
  effective: Record<FeatureKey, boolean>,
  allowed: Record<FeatureKey, boolean>,
  cargo: Partial<Record<AdminTracerKey, boolean>> | null,
): Record<FeatureKey, boolean> {
  if (!cargo) return effective
  const out = { ...effective }
  for (const k of ADMIN_TRACER_KEYS) {
    if (typeof cargo[k] === 'boolean') out[k] = allowed[k] === true && cargo[k] === true
  }
  // Un hijo con el padre apagado (por la empresa o por el cargo) queda apagado.
  return cascadeParents(out)
}
