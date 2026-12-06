/**
 * A1 — Alertas de faltas consecutivas sin duplicados (lógica pura, sin BD).
 * Antes cada guardado con la racha ≥ umbral creaba OTRA alerta.
 */
import type { AsistenciaAlerta, AsistenciaEstado } from '../types.js'

/** Ausencias seguidas desde la más reciente. `lista` va de la más reciente a la más antigua. */
export function rachaAusencias(lista: Array<{ estado: AsistenciaEstado }>): number {
  let n = 0
  for (const a of lista) {
    if (a.estado === 'ausente') n++
    else break
  }
  return n
}

export function nivelAlerta(racha: number, umbral: number): AsistenciaAlerta['nivel'] {
  return racha >= umbral + 2 ? 'critical' : 'warning'
}

type AlertaPrevia = Pick<AsistenciaAlerta, 'resuelta'> & { detalles?: Record<string, unknown> }

/**
 * - Racha menor que el umbral → nada (no se cierra sola: la cierra la coordinación).
 * - Sin alerta abierta (o la que hay está resuelta) → crear.
 * - Alerta abierta con la misma racha → nada.
 * - Racha distinta (subió, o empezó otra después de corregir) → actualizar.
 */
export function decidirAlerta(racha: number, umbral: number, alertaAbierta: AlertaPrevia | null | undefined): 'crear' | 'actualizar' | 'nada' {
  if (racha < Math.max(1, umbral)) return 'nada'
  if (!alertaAbierta || alertaAbierta.resuelta === true) return 'crear'
  const prev = Number(alertaAbierta.detalles?.faltasConsecutivas ?? 0)
  return prev === racha ? 'nada' : 'actualizar'
}

export function mensajeAlerta(nombre: string, racha: number): string {
  return `${nombre || 'Estudiante'} tiene ${racha} faltas consecutivas.`
}
