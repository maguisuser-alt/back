/**
 * Permisos por cargo (ADR 0014). Funciones PURAS: catálogo de módulos asignables,
 * validación del cuerpo de POST/PATCH de cargos y diff para la auditoría.
 */
import { defaultPermissionsByRole, type AccessModule, type CompanyType, type PermissionLevel, type Position } from '../types.js'
import { getDefaultModulesByType } from './access.js'
import { diffChanges, type AuditChange } from './config-audit.js'

export const POSITION_LEVELS: readonly PermissionLevel[] = ['view', 'edit', 'full']

export type CatalogEntry = {
  module: AccessModule
  label: string
  description: string
  group: string
  defaultLevel: 'view' | 'edit' | 'full'
  /** Tipos de empresa a los que aplica. */
  types: readonly CompanyType[]
}

const E: readonly CompanyType[] = ['empresa']
const A: readonly CompanyType[] = ['academia']
const B: readonly CompanyType[] = ['empresa', 'academia']

export const MODULE_CATALOG: readonly CatalogEntry[] = [
  { module: 'dashboard', label: 'Inicio', description: 'Vista principal con resumen.', group: 'General', defaultLevel: 'view', types: B },
  { module: 'turnos-fijos', label: 'Turnos fijos', description: 'Control de entradas y salidas en horarios rígidos.', group: 'Turnos', defaultLevel: 'view', types: E },
  { module: 'turnos-rotativos', label: 'Turnos rotativos', description: 'Asignación dinámica mañana/tarde/noche.', group: 'Turnos', defaultLevel: 'view', types: E },
  { module: 'horas-extras-recargos', label: 'Horas extras y recargos', description: 'Recargos nocturnos, dominicales y festivos.', group: 'Turnos', defaultLevel: 'view', types: E },
  { module: 'geolocalizacion', label: 'Geolocalización', description: 'Validación GPS contra puntos de operación.', group: 'Control de asistencia', defaultLevel: 'view', types: E },
  { module: 'permisos-ausencias', label: 'Permisos y ausencias', description: 'Licencias, vacaciones e incapacidades.', group: 'Control de asistencia', defaultLevel: 'view', types: E },
  { module: 'biometria-facial', label: 'Biometría / facial', description: 'Registro con WebAuthn o foto facial.', group: 'Control de asistencia', defaultLevel: 'view', types: E },
  { module: 'teletrabajo', label: 'Teletrabajo', description: 'Fichaje virtual desde cualquier lugar.', group: 'Control de asistencia', defaultLevel: 'view', types: E },
  { module: 'facturacion', label: 'Facturación', description: 'Cuentas de cobro con desglose por tipo de día.', group: 'Informes y facturación', defaultLevel: 'view', types: E },
  { module: 'informes', label: 'Informes', description: 'Reportes exportables.', group: 'Informes y facturación', defaultLevel: 'view', types: B },
  { module: 'asistencia-clase', label: 'Asistencia por clase', description: 'Pase de lista por asignatura.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'codigo-qr', label: 'Código QR', description: 'QR dinámico para confirmar presencia.', group: 'Asistencia académica', defaultLevel: 'view', types: A },
  { module: 'asistencia-docente', label: 'Asistencia docente', description: 'Verificación de horas cátedra.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'porcentaje-asistencia', label: '% mínimo asistencia', description: 'Control de faltas para aprobación.', group: 'Asistencia académica', defaultLevel: 'view', types: A },
  { module: 'justificaciones', label: 'Justificaciones', description: 'Excusas médicas o institucionales.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'alertas-inasistencia', label: 'Alertas inasistencia', description: 'Notificaciones por faltas consecutivas.', group: 'Asistencia académica', defaultLevel: 'view', types: A },
  { module: 'eventos-talleres', label: 'Eventos y talleres', description: 'Actividades extracurriculares.', group: 'Asistencia académica', defaultLevel: 'view', types: A },
  { module: 'gestionar-cursos', label: 'Gestionar cursos', description: 'Crear y editar cursos.', group: 'Gestión académica', defaultLevel: 'edit', types: A },
  { module: 'gestionar-asignaturas', label: 'Gestionar asignaturas', description: 'Crear y editar asignaturas.', group: 'Gestión académica', defaultLevel: 'edit', types: A },
  { module: 'gestionar-grupos-academicos', label: 'Gestionar grupos académicos', description: 'Crear y editar grupos.', group: 'Gestión académica', defaultLevel: 'edit', types: A },
  { module: 'confirmar-asistencia-clase', label: 'Confirmar asistencia de clase', description: 'Confirmar la asistencia tomada en clase.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'registrar-ingreso', label: 'Registrar ingreso', description: 'Registrar el ingreso a la institución.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'validar-ingresos', label: 'Validar ingresos', description: 'Validar ingresos pendientes.', group: 'Asistencia académica', defaultLevel: 'edit', types: A },
  { module: 'trazabilidad', label: 'Trazabilidad (Tracer)', description: 'Acceso al producto de trazabilidad.', group: 'Productos', defaultLevel: 'edit', types: B },
  { module: 'academia', label: 'Horarios (Academia)', description: 'Acceso al producto de horarios y academia.', group: 'Productos', defaultLevel: 'edit', types: B },
  { module: 'whatsapp-turnos', label: 'WhatsApp de turnos', description: 'Solicitudes y avisos de turnos por WhatsApp.', group: 'Productos', defaultLevel: 'edit', types: B },
  { module: 'configuracion', label: 'Configuración', description: 'Ajustes de la empresa, cargos, ubicaciones y usuarios.', group: 'Administración', defaultLevel: 'view', types: B },
  { module: 'crear-cargos', label: 'Crear cargos', description: 'Crear y editar cargos y sus permisos.', group: 'Administración', defaultLevel: 'edit', types: E },
  { module: 'crear-ubicaciones', label: 'Crear ubicaciones', description: 'Crear y editar ubicaciones.', group: 'Administración', defaultLevel: 'edit', types: E },
  { module: 'invitar-empleados', label: 'Invitar empleados', description: 'Enviar invitaciones.', group: 'Administración', defaultLevel: 'edit', types: E },
  { module: 'editar-empleados', label: 'Editar empleados', description: 'Editar datos de empleados.', group: 'Administración', defaultLevel: 'edit', types: E },
  { module: 'eliminar-empleados', label: 'Eliminar empleados', description: 'Desactivar o eliminar empleados.', group: 'Administración', defaultLevel: 'edit', types: E },
  { module: 'editar-turnos', label: 'Editar turnos', description: 'Modificar turnos asignados.', group: 'Turnos', defaultLevel: 'edit', types: E },
  { module: 'eliminar-turnos', label: 'Eliminar turnos', description: 'Eliminar turnos asignados.', group: 'Turnos', defaultLevel: 'edit', types: E },
]

/**
 * Módulos que el panel root controla con un interruptor por empresa (los demás son "base" y siempre están
 * disponibles). Debe coincidir con `assignableFeatures` del panel (Asignacion-register/src/lib/access.ts).
 */
export const PANEL_CONTROLLED_MODULES: readonly AccessModule[] = [
  'trazabilidad', 'academia', 'whatsapp-turnos', 'turnos-fijos', 'turnos-rotativos', 'horas-extras-recargos',
  'geolocalizacion', 'biometria-facial', 'facturacion', 'informes',
]

/** Controlados por interruptor que aplican al tipo de empresa (`academia` solo en tipo academia). */
export function controlledModulesFor(tipo: CompanyType): AccessModule[] {
  return PANEL_CONTROLLED_MODULES.filter((m) => m !== 'academia' || tipo === 'academia')
}

/** Módulos base del tipo: los que recibe el admin por defecto y el panel no controla ("Incluido siempre"). */
export function baseModulesFor(tipo: CompanyType): AccessModule[] {
  const controlled = new Set<string>(PANEL_CONTROLLED_MODULES)
  return defaultPermissionsByRole.admin[tipo].filter((m) => !controlled.has(m))
}

/** Módulos habilitados de la empresa tal como los lee el cargo: `enabledModules` ?? valores por defecto del tipo. */
export function effectiveEnabledModules(tipo: CompanyType, enabledModules: readonly AccessModule[] | undefined): AccessModule[] {
  return [...(enabledModules ?? getDefaultModulesByType(tipo))]
}

/** Módulos asignables a un cargo: los controlados que el panel muestra encendidos + los base; solo los del tipo. */
export function assignableCatalog(tipo: CompanyType, enabledModules: readonly AccessModule[] | undefined): CatalogEntry[] {
  const enabled = new Set<string>([...effectiveEnabledModules(tipo, enabledModules), ...baseModulesFor(tipo)])
  return MODULE_CATALOG.filter((e) => e.types.includes(tipo) && enabled.has(e.module))
}

export type PositionAccessInput = { permissions?: unknown; permissionLevels?: unknown; accessExplicit?: unknown }

export type PositionAccessErrorCode =
  | 'INVALID_BODY' | 'INVALID_MODULE' | 'MODULE_NOT_ENABLED' | 'INVALID_LEVEL' | 'PERMISSIONS_REQUIRED'

export type PositionAccessResult =
  | { ok: true; accessExplicit?: boolean; permissions?: AccessModule[]; permissionLevels?: Record<string, PermissionLevel> }
  | { ok: false; status: 400; code: PositionAccessErrorCode; message: string; details: Record<string, unknown> }

const bad = (code: PositionAccessErrorCode, message: string, details: Record<string, unknown> = {}): PositionAccessResult =>
  ({ ok: false, status: 400, code, message, details })

/**
 * Valida permisos de cargo. `strict` (accessExplicit=true, ahora o ya guardado) exige módulos válidos y
 * habilitados y niveles view/edit/full. Sin `strict` se conserva el comportamiento histórico (clientes viejos).
 */
export function validatePositionAccess(
  input: PositionAccessInput,
  ctx: { tipo: CompanyType; enabledModules: readonly AccessModule[] | undefined; currentExplicit?: boolean },
): PositionAccessResult {
  const { accessExplicit, permissions, permissionLevels } = input
  if (accessExplicit !== undefined && typeof accessExplicit !== 'boolean') {
    return bad('INVALID_BODY', '"accessExplicit" debe ser verdadero o falso.', { field: 'accessExplicit' })
  }
  const explicit = accessExplicit ?? ctx.currentExplicit ?? false
  if (!explicit) {
    return { ok: true, ...(accessExplicit !== undefined ? { accessExplicit } : {}) }
  }

  const catalog = assignableCatalog(ctx.tipo, ctx.enabledModules)
  const allowed = new Set<string>(catalog.map((e) => e.module))
  const known = new Set<string>(MODULE_CATALOG.map((e) => e.module))

  let perms: AccessModule[] | undefined
  if (permissions !== undefined) {
    if (!Array.isArray(permissions)) return bad('INVALID_BODY', '"permissions" debe ser una lista de módulos.', { field: 'permissions' })
    if (permissions.length > 60) return bad('INVALID_BODY', '"permissions" admite como máximo 60 elementos.', { field: 'permissions' })
    const unknown = permissions.filter((m) => typeof m !== 'string' || !known.has(m)).map((m) => String(m).slice(0, 60))
    if (unknown.length) return bad('INVALID_MODULE', `Módulos desconocidos: ${unknown.join(', ')}.`, { field: 'permissions', modules: [...new Set(unknown)] })
    const disabled = (permissions as string[]).filter((m) => !allowed.has(m))
    if (disabled.length) {
      return bad('MODULE_NOT_ENABLED', `Módulos no habilitados para tu empresa: ${[...new Set(disabled)].join(', ')}.`, { field: 'permissions', modules: [...new Set(disabled)] })
    }
    perms = [...new Set(permissions as AccessModule[])]
    if (perms.length === 0) return bad('PERMISSIONS_REQUIRED', 'Selecciona al menos un módulo para el cargo.', { field: 'permissions' })
  }

  let levels: Record<string, PermissionLevel> | undefined
  if (permissionLevels !== undefined && permissionLevels !== null) {
    if (typeof permissionLevels !== 'object' || Array.isArray(permissionLevels)) {
      return bad('INVALID_BODY', '"permissionLevels" debe ser un objeto módulo → nivel.', { field: 'permissionLevels' })
    }
    levels = {}
    for (const [m, level] of Object.entries(permissionLevels as Record<string, unknown>)) {
      if (!known.has(m)) return bad('INVALID_MODULE', `Módulo desconocido: ${m.slice(0, 60)}.`, { field: 'permissionLevels', modules: [m.slice(0, 60)] })
      if (!allowed.has(m)) return bad('MODULE_NOT_ENABLED', `Módulo no habilitado para tu empresa: ${m}.`, { field: 'permissionLevels', modules: [m] })
      if (typeof level !== 'string' || !(POSITION_LEVELS as readonly string[]).includes(level)) {
        return bad('INVALID_LEVEL', `Nivel no válido para ${m}. Usa view, edit o full.`, { field: 'permissionLevels', module: m })
      }
      levels[m] = level as PermissionLevel
    }
    // Los niveles de módulos que el cargo no incluye no tienen efecto: se descartan.
    if (perms) for (const m of Object.keys(levels)) if (!perms.includes(m as AccessModule)) delete levels[m]
  }
  return { ok: true, accessExplicit: true, ...(perms ? { permissions: perms } : {}), ...(levels ? { permissionLevels: levels } : {}) }
}

/** Cambios de permisos de un cargo para configAudit (solo claves que cambiaron). */
export function positionAuditChanges(
  before: Partial<Position> | null,
  after: Pick<Position, 'id' | 'nombre' | 'permissions' | 'permissionLevels' | 'accessExplicit'> & { tracerFeatures?: Record<string, boolean> | null },
): AuditChange[] {
  const tag = `${after.id} (${after.nombre})`
  const sortedPerms = (p?: readonly string[]) => [...(p ?? [])].sort()
  const pick = (p: (Omit<Partial<Position>, "tracerFeatures"> & { tracerFeatures?: Record<string, boolean> | null }) | null) => ({
    permissions: p ? sortedPerms(p.permissions) : null,
    permissionLevels: p?.permissionLevels ?? null,
    accessExplicit: p ? Boolean(p.accessExplicit) : null,
    // Una entrada por función de Tracer (ADR 0015): tracerFeatures.<clave>.
    ...Object.fromEntries(Object.entries(p?.tracerFeatures ?? {}).map(([k, v]) => [`tracerFeatures.${k}`, v])),
  })
  return diffChanges(pick(before), pick(after)).map((c) => ({ ...c, key: `${tag}.${c.key}` }))
}
