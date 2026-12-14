/**
 * Ajustes de trazabilidad que guarda el panel root (ADR 0010, plan §4.9). Funciones puras.
 *
 * `copy` es el registro de las últimas decisiones del root en `companies.settings.trazabilidadSettings`.
 * `sync` es lo que se aplica a `company_settings`: igual que `copy`, pero
 *  - `emailTo` solo viaja si CAMBIÓ respecto a la copia anterior (si no, el root borraría el correo del admin);
 *  - las claves nuevas (`locationsEnabled`, `watermark*`) solo existen si llegaron como booleanos, para que un
 *    panel viejo que no las envía no las conceda ni las revoque.
 */
import type { TracerState } from '../../trazabilidad/lib/tracer-features-admin.js'
import { FEATURE_KEYS } from '../../trazabilidad/lib/features.js'

export const ROOT_OPTIONAL_BOOLEAN_KEYS = ['locationsEnabled', 'watermark', 'watermarkDate', 'watermarkTime', 'watermarkLocation', 'dataImport', 'dataExport', 'dataWhatsapp', 'sendWhatsapp', 'sendCorreo'] as const

type Raw = Record<string, unknown>

export type RootTracerPlan = { copy: Raw; sync: Raw; emailChanged: boolean }

export function buildRootTracerSettings(input: Raw, previousEmailTo: string | undefined): RootTracerPlan {
  const bool = (k: string) => Boolean(input[k])
  const opLimitRaw = input.operationTypesLimit
  const operationTypesLimit = typeof opLimitRaw === 'number' && opLimitRaw >= 0 ? Math.round(opLimitRaw) : 0
  const emailTo = (typeof input.emailTo === 'string' ? input.emailTo : '').trim()

  const copy: Raw = {
    sheetsEnabled: bool('sheetsEnabled'),
    activityLog: bool('activityLog'),
    sendEmail: bool('sendEmail'),
    emailTo,
    whatsappTrazabilidad: bool('whatsappTrazabilidad'),
    whatsappUnified: bool('whatsappUnified'),
    whatsappAudio: bool('whatsappAudio'),
    whatsappCatalog: bool('whatsappCatalog'),
    whatsappDocument: bool('whatsappDocument'),
    markerEditor: bool('markerEditor'),
    registrarActividad: bool('registrarActividad'),
    // Encendidas por defecto (igual que en trazabilidad): solo se apagan si el root las desactiva
    // explícitamente. Un panel viejo que no las envía no las apaga.
    scannerEnabled: input.scannerEnabled !== false,
    addProduct: input.addProduct !== false,
    selectImage: input.selectImage !== false,
    pasteImage: input.pasteImage !== false,
    mfeEnabled: bool('mfeEnabled'),
    mfeExposeComponents: bool('mfeExposeComponents'),
    mfeEventBus: bool('mfeEventBus'),
    mfeDisableSharedPermissions: bool('mfeDisableSharedPermissions'),
    operationTypesLimit,
  }
  for (const k of ROOT_OPTIONAL_BOOLEAN_KEYS) {
    if (typeof input[k] === 'boolean') copy[k] = input[k]
  }

  const emailChanged = emailTo !== (previousEmailTo ?? '').trim()
  const sync: Raw = { ...copy }
  if (!emailChanged) delete sync.emailTo
  return { copy, sync, emailChanged }
}

/** Mapa plano para auditar: permitido por clave, límite y correo (el correo se enmascara al auditar). */
export function flattenTracerState(state: TracerState): Raw {
  const out: Raw = {}
  for (const k of FEATURE_KEYS) out[`allowed.${k}`] = state.allowed[k]
  out.operationTypesLimit = state.operationTypesLimit
  out.emailTo = state.emailTo
  return out
}
