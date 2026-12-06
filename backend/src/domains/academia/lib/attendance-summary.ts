/**
 * A4 — % de asistencia y semáforo por alumno (lógica pura, sin BD).
 * Igual que /student/:userId/porcentaje-asistencia: presente, tardanza y justificado
 * cuentan como asistencia; excusa_pendiente cuenta en el total pero no como asistencia.
 */
import type { AsistenciaEstado } from '../types.js'

export type Semaforo = 'ok' | 'riesgo' | 'excedido' | 'sin_datos'

export type ConteoAsistencia = {
  totalSesiones: number
  presentes: number
  tardanzas: number
  justificados: number
  ausentes: number
  excusasPendientes: number
  porcentajeAsistencia: number | null
  porcentajeAsistenciaEstricto: number | null
  porcentajeInasistencia: number | null
}

const r1 = (n: number) => Math.round(n * 10) / 10

export function contarAsistencia(atts: Array<{ estado: AsistenciaEstado }>): ConteoAsistencia {
  const c = (e: AsistenciaEstado) => atts.filter((a) => a.estado === e).length
  const total = atts.length
  const presentes = c('presente')
  const tardanzas = c('tardanza')
  const justificados = c('justificado')
  const asistio = presentes + tardanzas + justificados
  // Sin registros no hay porcentaje (antes salía 0 % como si hubiera faltado a todo).
  const pa = total ? r1((asistio / total) * 100) : null
  return {
    totalSesiones: total,
    presentes,
    tardanzas,
    justificados,
    ausentes: c('ausente'),
    excusasPendientes: c('excusa_pendiente'),
    porcentajeAsistencia: pa,
    porcentajeAsistenciaEstricto: total ? r1((presentes / total) * 100) : null,
    porcentajeInasistencia: pa === null ? null : r1(100 - pa),
  }
}

/** ≥ máximo → excedido; ≥ 75 % del máximo → riesgo; si no → ok. */
export function semaforo(porcentajeInasistencia: number | null, maxInasistencia = 20): Semaforo {
  if (porcentajeInasistencia === null) return 'sin_datos'
  const max = maxInasistencia > 0 ? maxInasistencia : 20
  if (porcentajeInasistencia >= max) return 'excedido'
  if (porcentajeInasistencia >= 0.75 * max) return 'riesgo'
  return 'ok'
}

export type AlumnoResumenInput = { userId: string; nombreCompleto?: string; codigo?: string; academicGroupIds: string[]; acudiente?: { nombre: string; telefono?: string } }
export type AlumnoResumen = AlumnoResumenInput & ConteoAsistencia & { semaforo: Semaforo }

const RANK: Record<Semaforo, number> = { excedido: 0, riesgo: 1, ok: 2, sin_datos: 3 }

/**
 * Un renglón por alumno (aunque no tenga registros: aparece como sin_datos).
 * Orden: peor % de inasistencia primero; sin datos al final.
 */
export function resumirPorAlumno(
  alumnos: AlumnoResumenInput[],
  atts: Array<{ estudianteUserId: string; estado: AsistenciaEstado }>,
  maxInasistencia = 20,
): AlumnoResumen[] {
  const porAlumno = new Map<string, Array<{ estado: AsistenciaEstado }>>()
  for (const a of atts) {
    if (!porAlumno.has(a.estudianteUserId)) porAlumno.set(a.estudianteUserId, [])
    porAlumno.get(a.estudianteUserId)!.push(a)
  }
  return alumnos
    .map((al) => {
      const conteo = contarAsistencia(porAlumno.get(al.userId) ?? [])
      return { ...al, ...conteo, semaforo: semaforo(conteo.porcentajeInasistencia, maxInasistencia) }
    })
    .sort((a, b) => {
      const r = RANK[a.semaforo] - RANK[b.semaforo]
      if (r !== 0) return r
      const d = (b.porcentajeInasistencia ?? -1) - (a.porcentajeInasistencia ?? -1)
      if (d !== 0) return d
      return String(a.nombreCompleto ?? '').localeCompare(String(b.nombreCompleto ?? ''), 'es')
    })
}

/** Resta días a una fecha AAAA-MM-DD. */
export function restarDias(iso: string, dias: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d - dias)).toISOString().slice(0, 10)
}
