/**
 * A1 / A2 — Reglas de confirmación de asistencia (lógica pura, sin BD).
 */
import type { AsistenciaEstado, StudentAttendance } from '../types.js'

export const ESTADOS_VALIDOS: AsistenciaEstado[] = ['presente', 'ausente', 'tardanza', 'justificado', 'excusa_pendiente']

export type MotivoOmision = 'justificado' | 'confirmacion_mas_reciente' | 'no_pertenece_al_grupo'
export type Decision = { accion: 'aplicar' } | { accion: 'omitir'; motivo: MotivoOmision }

type Existente = Pick<StudentAttendance, 'estado'> & Partial<Pick<StudentAttendance, 'confirmadoPorDocenteA' | 'confirmadoPorDocente' | 'horaIngreso'>>

/** Instante válido del cliente (ISO) o null. Uno del futuro lejano se ignora. */
export function parseClientSavedAt(value: unknown, now = Date.now()): number | null {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  if (ms > now + 5 * 60_000) return null
  return ms
}

/**
 * ¿Se aplica el estado que llega del docente sobre lo que ya hay?
 *  - Una excusa aprobada (justificado) no baja a ausente/tardanza/pendiente; solo a presente.
 *  - Si lo guardado se confirmó DESPUÉS de `clientSavedAt`, gana lo guardado
 *    (una cola offline vieja no pisa un guardado posterior desde otro equipo).
 *  - Sin `clientSavedAt` (clientes antiguos) se aplica como antes.
 */
export function resolverConfirmacion(existente: Existente | null | undefined, entrante: AsistenciaEstado, clientSavedAtMs: number | null): Decision {
  if (!existente) return { accion: 'aplicar' }
  if (existente.estado === 'justificado' && entrante !== 'presente' && entrante !== 'justificado') {
    return { accion: 'omitir', motivo: 'justificado' }
  }
  if (clientSavedAtMs !== null && existente.confirmadoPorDocenteA) {
    const prev = Date.parse(existente.confirmadoPorDocenteA)
    if (Number.isFinite(prev) && prev > clientSavedAtMs) return { accion: 'omitir', motivo: 'confirmacion_mas_reciente' }
  }
  return { accion: 'aplicar' }
}

/**
 * A2 — ¿El escaneo del QR registra el ingreso?
 * No, si el docente ya confirmó la lista, si ya marcó ingreso (un segundo escaneo
 * no debe pasar un "presente" a "tardanza") o si tiene excusa aprobada.
 */
export function debeRegistrarIngresoQr(existente: Existente | null | undefined): boolean {
  if (!existente) return true
  if (existente.confirmadoPorDocente) return false
  if (existente.horaIngreso) return false
  if (existente.estado === 'justificado') return false
  return true
}

export type ResumenSesion = {
  totalEstudiantes: number
  presentes: number
  ausentes: number
  tardanzas: number
  justificados: number
  porcentajeConfirmado: number
}

/** Resumen de la sesión a partir de TODAS sus asistencias (después de escribir). */
export function calcularResumenSesion(atts: Array<Pick<StudentAttendance, 'estado' | 'estudianteUserId'> & { confirmadoPorDocente?: boolean }>, estudianteUserIds: string[]): ResumenSesion {
  const delGrupo = new Set(estudianteUserIds)
  const list = delGrupo.size ? atts.filter((a) => delGrupo.has(a.estudianteUserId)) : atts
  const total = estudianteUserIds.length
  const c = (e: AsistenciaEstado) => list.filter((a) => a.estado === e).length
  return {
    totalEstudiantes: total,
    presentes: c('presente'),
    ausentes: c('ausente'),
    tardanzas: c('tardanza'),
    justificados: c('justificado'),
    porcentajeConfirmado: total ? Math.round((list.filter((a) => a.confirmadoPorDocente).length / total) * 100) : 0,
  }
}
