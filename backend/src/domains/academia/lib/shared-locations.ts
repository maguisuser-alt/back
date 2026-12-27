/**
 * Sedes compartidas entre Klock y Horarios.
 *
 * Una institución de Horarios vinculada a una empresa de Klock (`externalId`)
 * usa las MISMAS sedes que Klock: se leen y se escriben en la colección de
 * sedes de turnos (Configuración → Sedes, con mapa y radio). Así una sede
 * creada o movida en cualquiera de los dos se ve igual en el otro, con la misma
 * latitud, longitud y radio para validar la asistencia.
 *
 * Las sedes que una institución vinculada tenía solo en Horarios se pasan a
 * Klock con el MISMO id (las clases que las usan no cambian).
 * Instituciones sin vínculo siguen con sus sedes propias.
 */
import type { Location } from '../types.js'

/** Mapa institución de Horarios → empresa de Klock (solo las vinculadas). */
export function linkedCompanies(companies: Array<{ id: string; externalId?: string }>): Map<string, string> {
  const map = new Map<string, string>()
  for (const c of companies) if (c.externalId) map.set(c.id, c.externalId)
  return map
}

/**
 * Sedes que ve Horarios: las propias de instituciones sin vínculo, las de Klock
 * (con el companyId de Horarios) para las vinculadas y, mientras no se hayan
 * migrado, las que esas instituciones tenían solo en Horarios.
 */
export function mergeLocations(
  academiaLocations: Location[],
  turnosLocations: Location[],
  linked: Map<string, string>,
): Location[] {
  const byTurnos = new Map<string, string>() // empresa de Klock → institución de Horarios
  for (const [acad, turnos] of linked) byTurnos.set(turnos, acad)
  const out: Location[] = []
  const seen = new Set<string>()
  for (const l of turnosLocations) {
    const acad = byTurnos.get(l.companyId)
    if (!acad) continue
    out.push({ ...l, companyId: acad })
    seen.add(l.id)
  }
  for (const l of academiaLocations) {
    if (linked.has(l.companyId) && seen.has(l.id)) continue
    out.push(l)
  }
  return out
}
