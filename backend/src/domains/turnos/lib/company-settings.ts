/**
 * Lista blanca de ajustes de empresa y validación pura del PATCH /settings (ADR 0008, plan §5.1).
 *
 * `SETTINGS_SPEC` es la fuente única de los rangos: el frontend copia la tabla y una prueba de contrato compara
 * las claves. `validateSettingsPatch` no toca la base: devuelve qué escribir (`$set`/`$unset` por clave) o el
 * primer error. Si hay algún error NO se escribe nada (atomicidad).
 */
import type { AccessModule, CompanySettings, CompanyType } from '../types.js'

export type SettingKind = 'boolean' | 'int' | 'number' | 'half-step' | 'timezone'

export type SettingSpec = {
  /** Nombre legible para los mensajes de error. */
  label: string
  kind: SettingKind
  min?: number
  max?: number
  /** `null` = volver al valor por defecto (`$unset`). Solo en campos opcionales. */
  nullable: boolean
  /** Módulo que la empresa debe tener activo para poder cambiarlo. */
  module?: AccessModule
  /** Solo para empresas de este tipo. */
  tipo?: CompanyType
}

export const SETTINGS_SPEC = {
  requireBiometric: { label: 'Exigir biometría', kind: 'boolean', nullable: false, module: 'biometria-facial' },
  habilitarLivenessDetection: { label: 'Prueba de vida', kind: 'boolean', nullable: true, module: 'biometria-facial' },
  requireLoginVerification: { label: 'Exigir rostro o huella para ingresar', kind: 'boolean', nullable: true },
  requirePhoto: { label: 'Exigir foto', kind: 'boolean', nullable: false },
  requireLocationValidation: { label: 'Validar ubicación', kind: 'boolean', nullable: false, module: 'geolocalizacion' },
  allowAutoCloseMinutes: { label: 'Cierre automático (minutos)', kind: 'int', min: 0, max: 1440, nullable: false },
  autoCloseGraceMinutes: { label: 'Gracia de cierre automático (minutos)', kind: 'int', min: 0, max: 1440, nullable: true },
  defaultConfirmHoursLimit: { label: 'Límite de horas para confirmar', kind: 'number', min: 0, max: 168, nullable: false },
  timezone: { label: 'Zona horaria', kind: 'timezone', nullable: false },
  billingRateDefault: { label: 'Tarifa por hora', kind: 'number', min: 0, max: 10_000_000, nullable: true, module: 'facturacion', tipo: 'empresa' },
  recargoNocturno: { label: 'Recargo nocturno', kind: 'number', min: 0, max: 300, nullable: true, module: 'horas-extras-recargos', tipo: 'empresa' },
  recargoFestivo: { label: 'Recargo festivo', kind: 'number', min: 0, max: 300, nullable: true, module: 'horas-extras-recargos', tipo: 'empresa' },
  recargoDominical: { label: 'Recargo dominical', kind: 'number', min: 0, max: 300, nullable: true, module: 'horas-extras-recargos', tipo: 'empresa' },
  nocturnoInicioHora: { label: 'Inicio del horario nocturno', kind: 'int', min: 0, max: 23, nullable: true, module: 'horas-extras-recargos', tipo: 'empresa' },
  nocturnoFinHora: { label: 'Fin del horario nocturno', kind: 'int', min: 0, max: 23, nullable: true, module: 'horas-extras-recargos', tipo: 'empresa' },
  jornadaOrdinaria: { label: 'Jornada ordinaria (horas)', kind: 'half-step', min: 1, max: 24, nullable: true, tipo: 'empresa' },
  permitirTeletrabajo: { label: 'Permitir teletrabajo', kind: 'boolean', nullable: true, module: 'teletrabajo', tipo: 'empresa' },
  permitirPermutaTurnos: { label: 'Permitir permuta de turnos', kind: 'boolean', nullable: true, tipo: 'empresa' },
  recordatorioMinutosAntes: { label: 'Recordatorio (minutos antes)', kind: 'int', min: 0, max: 1440, nullable: true, module: 'whatsapp-turnos', tipo: 'empresa' },
  maxInasistenciaPorcentaje: { label: 'Máximo de inasistencia (%)', kind: 'number', min: 0, max: 100, nullable: true, tipo: 'academia' },
  duracionBloque: { label: 'Duración del bloque (minutos)', kind: 'int', min: 5, max: 240, nullable: true, tipo: 'academia' },
  alertaFaltasConsecutivas: { label: 'Alerta de faltas consecutivas', kind: 'int', min: 1, max: 30, nullable: true, tipo: 'academia' },
  toleranciaIngresoMin: { label: 'Tolerancia de ingreso (minutos)', kind: 'int', min: 0, max: 120, nullable: true, tipo: 'academia' },
  maxTardanzaSinFaltaMin: { label: 'Tardanza máxima sin falta (minutos)', kind: 'int', min: 0, max: 240, nullable: true, tipo: 'academia' },
  requiereExcusaFormal: { label: 'Exigir excusa formal', kind: 'boolean', nullable: true, tipo: 'academia' },
  habilitarQrDinamico: { label: 'QR dinámico', kind: 'boolean', nullable: true, tipo: 'academia' },
  requiereConfirmacionDocente: { label: 'Confirmación del docente', kind: 'boolean', nullable: true, tipo: 'academia' },
} as const satisfies Record<string, SettingSpec>

export type SettingsKey = keyof typeof SETTINGS_SPEC

/** Claves que el cliente no puede escribir por este endpoint: se ignoran y se devuelven en `ignoredKeys`. */
export const RESERVED_SETTINGS_KEYS: readonly string[] = ['trazabilidadSettings', 'branding']

export type PatchValue = boolean | number | string | null

export type SettingsPatchError = {
  ok: false
  status: 400 | 403
  code: 'INVALID_SETTING' | 'INVALID_BODY' | 'ROOT_ONLY_FIELD' | 'SETTING_NOT_AVAILABLE'
  message: string
  details?: Record<string, unknown>
}

export type SettingsPatchPlan = {
  ok: true
  /** Solo las claves cuyo valor cambia respecto a lo guardado. */
  $set: Partial<Record<SettingsKey, boolean | number | string>>
  $unset: SettingsKey[]
  /** Claves desconocidas o reservadas, sin efecto. */
  ignoredKeys: string[]
  /** Antes/después de las claves que cambian (para la auditoría). */
  changes: Array<{ key: string; before: unknown; after: unknown }>
}

export type SettingsPatchContext = {
  tipo: CompanyType
  /** Módulos efectivos de la empresa: `enabledModules ?? defaults del tipo` (misma regla que lib/access.ts). */
  modules: readonly string[]
  /** Ajustes guardados hoy (para calcular qué cambió). */
  current?: Partial<CompanySettings> | null
}

const INVALID_BODY: SettingsPatchError = {
  ok: false, status: 400, code: 'INVALID_BODY', message: 'El cuerpo de la petición no es válido.',
}

export function isValidTimezone(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return false
  try {
    new Intl.DateTimeFormat('es-CO', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** Comprueba un valor contra su especificación. Devuelve el motivo del rechazo o null si es válido. */
export function checkSettingValue(spec: SettingSpec, value: unknown): string | null {
  switch (spec.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'debe ser verdadero o falso'
    case 'timezone':
      return isValidTimezone(value) ? null : 'debe ser una zona horaria válida (por ejemplo America/Bogota)'
    default: {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'debe ser un número'
      if (spec.kind === 'int' && !Number.isInteger(value)) return 'debe ser un número entero'
      if (spec.kind === 'half-step' && !Number.isInteger(value * 2)) return 'debe ir de 0,5 en 0,5'
      if (value < (spec.min ?? -Infinity) || value > (spec.max ?? Infinity)) {
        return `debe estar entre ${spec.min} y ${spec.max}`
      }
      return null
    }
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Compara dos listas de módulos como conjuntos (sin importar orden ni repetidos). */
export function sameModuleSet(a: readonly unknown[], b: readonly unknown[]): boolean {
  const sa = new Set(a.filter((m): m is string => typeof m === 'string'))
  const sb = new Set(b.filter((m): m is string => typeof m === 'string'))
  if (sa.size !== sb.size) return false
  for (const m of sa) if (!sb.has(m)) return false
  return true
}

/**
 * Valida el cuerpo de PATCH /settings. No escribe nada: devuelve el plan o el primer error.
 * `enabledModules` solo se acepta si es igual al actual (lo cambia el root).
 */
export function validateSettingsPatch(body: unknown, ctx: SettingsPatchContext): SettingsPatchPlan | SettingsPatchError {
  if (body !== undefined && body !== null && !isPlainObject(body)) return INVALID_BODY
  const { settings, enabledModules } = (body ?? {}) as Record<string, unknown>

  if (enabledModules !== undefined && enabledModules !== null) {
    if (!Array.isArray(enabledModules)) return INVALID_BODY
    if (!sameModuleSet(enabledModules, ctx.modules)) {
      return {
        ok: false, status: 403, code: 'ROOT_ONLY_FIELD',
        message: 'Los módulos de la empresa solo los cambia el administrador del sistema.',
      }
    }
  }
  if (settings !== undefined && settings !== null && !isPlainObject(settings)) return INVALID_BODY

  const plan: SettingsPatchPlan = { ok: true, $set: {}, $unset: [], ignoredKeys: [], changes: [] }
  const current = (ctx.current ?? {}) as Record<string, unknown>

  for (const [key, value] of Object.entries((settings ?? {}) as Record<string, unknown>)) {
    // `Object.hasOwn` evita que '__proto__' o 'constructor' pasen por la tabla.
    if (RESERVED_SETTINGS_KEYS.includes(key) || !Object.hasOwn(SETTINGS_SPEC, key)) {
      plan.ignoredKeys.push(key)
      continue
    }
    const spec: SettingSpec = SETTINGS_SPEC[key as SettingsKey]
    if ((spec.tipo && spec.tipo !== ctx.tipo) || (spec.module && !ctx.modules.includes(spec.module))) {
      return {
        ok: false, status: 403, code: 'SETTING_NOT_AVAILABLE',
        message: 'Esta opción no está incluida en los módulos de tu empresa.',
        details: { key, module: spec.module ?? null, tipo: spec.tipo ?? null },
      }
    }
    if (value === null) {
      if (!spec.nullable) {
        return {
          ok: false, status: 400, code: 'INVALID_SETTING',
          message: `El valor de «${spec.label}» no puede quedar vacío.`,
          details: { key, reason: 'required' },
        }
      }
      if (current[key] !== undefined && current[key] !== null) {
        plan.$unset.push(key as SettingsKey)
        plan.changes.push({ key, before: current[key], after: null })
      }
      continue
    }
    const reason = checkSettingValue(spec, value)
    if (reason) {
      return {
        ok: false, status: 400, code: 'INVALID_SETTING',
        message: `El valor de «${spec.label}» ${reason}.`,
        details: { key, reason },
      }
    }
    if (current[key] !== value) {
      ;(plan.$set as Record<string, unknown>)[key] = value
      plan.changes.push({ key, before: current[key] ?? null, after: value })
    }
  }
  return plan
}

/** Convierte el plan en el `update` de Mongo con rutas `settings.<clave>` solamente. */
export function buildSettingsUpdate(plan: SettingsPatchPlan): { $set?: Record<string, unknown>; $unset?: Record<string, ''> } | null {
  const update: { $set?: Record<string, unknown>; $unset?: Record<string, ''> } = {}
  const set = Object.entries(plan.$set)
  if (set.length) update.$set = Object.fromEntries(set.map(([k, v]) => [`settings.${k}`, v]))
  if (plan.$unset.length) update.$unset = Object.fromEntries(plan.$unset.map((k) => [`settings.${k}`, '' as const]))
  return update.$set || update.$unset ? update : null
}
