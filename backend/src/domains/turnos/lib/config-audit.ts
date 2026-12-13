/**
 * Auditoría mínima de cambios de configuración (ADR 0013).
 *
 * - Solo se registran las claves que cambiaron; si nada cambió no se escribe.
 * - Sin IP ni user-agent (minimización, Ley 1581). `emailTo` se enmascara.
 * - De buen esfuerzo: si la escritura falla se registra en consola y NO se falla la operación.
 */
import { randomUUID } from 'node:crypto'
import type { ConfigAuditArea, ConfigAuditDoc } from '../types.js'

export type AuditChange = ConfigAuditDoc['changes'][number]

/** 'ana@dominio.co' → 'a***@dominio.co'. Lo que no parece un correo se reemplaza por '***'. */
export function maskEmail(email: string): string {
  const value = String(email ?? '').trim()
  const at = value.lastIndexOf('@')
  if (at < 1) return value ? '***' : ''
  return `${value[0]}***${value.slice(at)}`
}

/** Enmascara una lista 'a@b.co, c@d.co' conservando el separador. */
export function maskEmailList(list: string): string {
  return String(list ?? '').split(/[,;]/).map((e) => maskEmail(e)).filter(Boolean).join(', ')
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * Compara dos mapas y devuelve solo las claves cuyo valor cambió (null y ausente cuentan igual).
 * `mask` permite ocultar el valor de una clave concreta en el registro (p. ej. emailTo).
 */
export function diffChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  mask: Record<string, (v: unknown) => unknown> = {},
): AuditChange[] {
  const out: AuditChange[] = []
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const key of keys) {
    const b = before[key] ?? null
    const a = after[key] ?? null
    if (same(b, a)) continue
    const m = mask[key]
    out.push({ key, before: m ? m(b) : b, after: m ? m(a) : a })
  }
  return out
}

export function buildConfigAudit(input: {
  companyId: string
  area: ConfigAuditArea
  actorUserId: string
  actorName?: string
  changes: AuditChange[]
  now?: Date
}): ConfigAuditDoc {
  return {
    id: randomUUID(),
    companyId: input.companyId,
    area: input.area,
    actorUserId: input.actorUserId,
    ...(input.actorName ? { actorName: input.actorName } : {}),
    changes: input.changes,
    at: (input.now ?? new Date()).toISOString(),
  }
}

export type ConfigAuditSink = {
  insertAudit(doc: ConfigAuditDoc): Promise<void>
}

/** Registra la auditoría sin lanzar nunca: devuelve false si no había cambios o si falló. */
export async function recordConfigAudit(
  sink: ConfigAuditSink,
  input: Parameters<typeof buildConfigAudit>[0],
): Promise<boolean> {
  if (input.changes.length === 0) return false
  try {
    await sink.insertAudit(buildConfigAudit(input))
    return true
  } catch (err) {
    // Sin datos sensibles: solo área y empresa.
    console.error('[config-audit] No se pudo registrar el cambio (%s, %s):', input.area, input.companyId, err instanceof Error ? err.message : err)
    return false
  }
}

export type LastChange = { at: string; actorName: string; area: ConfigAuditArea }

/** Nombre mostrable del actor de un registro. */
export function actorLabel(doc: Pick<ConfigAuditDoc, 'actorUserId' | 'actorName'>): string {
  if (doc.actorName) return doc.actorName
  return doc.actorUserId === 'root' ? 'Administrador del sistema' : 'Un administrador'
}

export function toLastChange(doc: ConfigAuditDoc | null): LastChange | null {
  return doc ? { at: doc.at, actorName: actorLabel(doc), area: doc.area } : null
}

// ── Mongo ───────────────────────────────────────────────────────────────────
export async function insertConfigAudit(doc: ConfigAuditDoc): Promise<void> {
  const { getConfigAuditCollection } = await import('./mongodb.js')
  await (await getConfigAuditCollection()).insertOne({ ...doc } as never)
}

export async function listConfigAudit(companyId: string, area: ConfigAuditArea | undefined, limit: number): Promise<ConfigAuditDoc[]> {
  const { getConfigAuditCollection } = await import('./mongodb.js')
  const filter: Record<string, unknown> = { companyId }
  if (area) filter.area = area
  return (await (await getConfigAuditCollection()).find(filter as never).project({ _id: 0 }).sort({ at: -1 }).limit(limit).toArray()) as unknown as ConfigAuditDoc[]
}

export async function lastConfigChange(companyId: string, areas?: ConfigAuditArea[]): Promise<ConfigAuditDoc | null> {
  const { getConfigAuditCollection } = await import('./mongodb.js')
  const filter: Record<string, unknown> = { companyId }
  if (areas?.length) filter.area = { $in: areas }
  const rows = await (await getConfigAuditCollection()).find(filter as never).project({ _id: 0 }).sort({ at: -1 }).limit(1).toArray()
  return (rows[0] as unknown as ConfigAuditDoc) ?? null
}
