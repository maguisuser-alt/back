/**
 * Reglas puras (sin base de datos) del acceso a Horarios:
 *  - qué rol tiene en Horarios un usuario de turnos;
 *  - formato del PIN;
 *  - límite de intentos fallidos de ingreso.
 */
import type { UserRole } from '../types.js'

/**
 * Rol en Horarios de un usuario de turnos. Los EMPLEADOS salen de turnos:
 * admin → admin, supervisor → supervisor (coordinador), el resto → docente.
 * Un "estudiante" de turnos (empresas tipo academia) sigue siendo estudiante.
 */
export function staffRoleFor(turnosRole: string | undefined): UserRole {
  if (turnosRole === 'admin') return 'admin'
  if (turnosRole === 'supervisor') return 'supervisor'
  if (turnosRole === 'estudiante') return 'estudiante'
  return 'docente'
}

export function cargoFor(role: UserRole, turnosCargo?: string): string {
  const c = (turnosCargo ?? '').trim()
  if (c) return c
  if (role === 'admin') return 'Administrador'
  if (role === 'supervisor') return 'Coordinador'
  if (role === 'estudiante') return 'Estudiante'
  return 'Docente'
}

/** PIN de 4 a 6 dígitos. */
export function isValidPin(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4,6}$/.test(v)
}

/** PIN demasiado fácil (1111, 1234, 4321…). */
export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true
  const asc = '0123456789'
  const desc = '9876543210'
  return asc.includes(pin) || desc.includes(pin)
}

/** Documento que no puede usarse para ingresar (usuario puente interno). */
export function isReservedDocument(doc: string): boolean {
  return /^embed-admin-/i.test(doc)
}

/**
 * Límite de intentos fallidos por clave (documento o IP): al pasar `max`
 * fallos dentro de `windowMs`, la clave queda bloqueada hasta que la ventana
 * expire. Un ingreso correcto limpia la clave.
 */
export function createAttemptLimiter(opts: { max: number; windowMs: number }) {
  const fails = new Map<string, number[]>()
  const recent = (key: string, now: number) => (fails.get(key) ?? []).filter((t) => now - t < opts.windowMs)
  return {
    /** Milisegundos de espera si está bloqueada (0 = puede intentar). */
    blockedFor(key: string, now: number): number {
      const r = recent(key, now)
      if (r.length < opts.max) return 0
      return Math.max(0, opts.windowMs - (now - r[0]))
    },
    fail(key: string, now: number): void {
      const r = recent(key, now)
      r.push(now)
      fails.set(key, r)
      // Acota memoria: borra claves viejas de vez en cuando.
      if (fails.size > 5000) for (const [k, v] of fails) if (!v.some((t) => now - t < opts.windowMs)) fails.delete(k)
    },
    reset(key: string): void { fails.delete(key) },
  }
}
