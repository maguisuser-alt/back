/**
 * Vínculo entre TURNOS y HORARIOS (antes "Academia").
 *
 *  - Los EMPLEADOS (admin, coordinadores, docentes) salen de turnos: cada
 *    usuario de turnos tiene su usuario en Horarios (`externalUserId`) con el
 *    rol que le corresponde. En instituciones vinculadas a turnos no se crean
 *    empleados a mano en Horarios.
 *  - Los ALUMNOS se crean solo en Horarios (admin o enlace de invitación).
 *  - El PIN de ingreso se guarda en una colección aparte (`userPins`), así
 *    nunca sale en las respuestas que devuelven el usuario completo.
 */
import { comparePassword, hashPassword } from './auth.js'
import { getDefaultModulesByType, getDefaultSettings } from './access.js'
import { createCompany, createUser, readDatabase, updateCompany, updateUser } from './database.js'
import { getDb } from './mongodb.js'
import { cargoFor, staffRoleFor } from './staff-link.js'
import {
  getCompaniesCollection as getTurnosCompanies,
  getUsersCollection as getTurnosUsers,
} from '../../turnos/lib/mongodb.js'
import type { Company, User } from '../types.js'

// ── PIN ─────────────────────────────────────────────────────────────────────
const PINS = 'userPins'

async function pins() {
  return (await getDb()).collection<{ userId: string; pinHash: string; updatedAt: string }>(PINS)
}

export async function hasPin(userId: string): Promise<boolean> {
  return Boolean(await (await pins()).findOne({ userId }, { projection: { _id: 1 } }))
}

export async function checkPin(userId: string, pin: string): Promise<boolean> {
  const doc = await (await pins()).findOne({ userId })
  return Boolean(doc && await comparePassword(pin, doc.pinHash))
}

export async function setPin(userId: string, pin: string): Promise<void> {
  const pinHash = await hashPassword(pin)
  await (await pins()).updateOne({ userId }, { $set: { userId, pinHash, updatedAt: new Date().toISOString() } }, { upsert: true })
}

export async function clearPin(userId: string): Promise<void> {
  await (await pins()).deleteOne({ userId })
}

/** De una lista de usuarios, los que ya crearon su PIN (una sola consulta). */
export async function usersWithPin(userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const docs = await (await pins()).find({ userId: { $in: userIds } }, { projection: { _id: 0, userId: 1 } }).toArray()
  return new Set(docs.map((d) => d.userId))
}

// ── Turnos ──────────────────────────────────────────────────────────────────
interface TurnosUser {
  id: string
  companyId: string
  nombreCompleto: string
  tipoDocumento?: string
  numeroDocumento: string
  correo?: string
  telefono?: string
  cargo?: string
  role?: string
  activa?: boolean
}

interface TurnosCompany { id: string; nombre?: string; activa?: boolean }

export async function readTurnosUser(id: string): Promise<TurnosUser | null> {
  return (await (await getTurnosUsers()).findOne({ id } as never, { projection: { _id: 0 } })) as TurnosUser | null
}

export async function readTurnosCompany(id: string): Promise<TurnosCompany | null> {
  return (await (await getTurnosCompanies()).findOne({ id } as never, { projection: { _id: 0 } })) as TurnosCompany | null
}

async function turnosUsersByDocument(doc: string): Promise<TurnosUser[]> {
  return (await (await getTurnosUsers()).find({ numeroDocumento: doc } as never, { projection: { _id: 0 } }).toArray()) as unknown as TurnosUser[]
}

async function turnosUsersOfCompany(companyId: string): Promise<TurnosUser[]> {
  return (await (await getTurnosUsers()).find({ companyId } as never, { projection: { _id: 0 } }).toArray()) as unknown as TurnosUser[]
}

/** Institución de Horarios para una empresa de turnos (la crea si no existe). */
export async function ensureCompanyForTurnos(turnosCompanyId: string, nombre?: string): Promise<Company> {
  const db = await readDatabase()
  let company = db.companies.find((c) => c.externalId === turnosCompanyId)
  const name = (nombre ?? '').trim() || company?.nombre || 'Institución'
  if (!company) {
    try {
      company = await createCompany({
        externalId: turnosCompanyId,
        nombre: name,
        nit: `EXT-${turnosCompanyId}`,
        correo: `academia+${turnosCompanyId}@klock.local`,
        tipo: 'academia',
        enabledModules: getDefaultModulesByType(),
        settings: getDefaultSettings(),
        activa: true,
        createdAt: new Date().toISOString(),
      })
    } catch (e) {
      // Carrera: otra petición la creó con el mismo externalId.
      company = (await readDatabase()).companies.find((c) => c.externalId === turnosCompanyId)
      if (!company) throw e
    }
  } else if (nombre && company.nombre !== name) {
    company.nombre = name
    await updateCompany(company)
  }
  return company
}

/** Una sola creación a la vez por usuario de turnos (evita duplicados). */
const upserting = new Map<string, Promise<User>>()

/**
 * Usuario de Horarios de un empleado de turnos: lo crea o lo actualiza
 * (nombre, correo, rol). Si ya existía uno creado a mano con el mismo
 * documento en esa institución, se vincula en vez de duplicarlo.
 */
export function upsertStaffUser(company: Company, tu: TurnosUser): Promise<User> {
  const key = tu.id
  const running = upserting.get(key)
  if (running) return running
  const p = (async () => {
    const db = await readDatabase()
    const role = staffRoleFor(tu.role)
    const existing = db.users.find((u) => u.externalUserId === tu.id)
      ?? db.users.find((u) => u.companyId === company.id && u.numeroDocumento === tu.numeroDocumento && !u.externalUserId)
    const base = {
      nombreCompleto: tu.nombreCompleto || existing?.nombreCompleto || 'Usuario',
      tipoDocumento: tu.tipoDocumento || existing?.tipoDocumento || 'CC',
      numeroDocumento: tu.numeroDocumento,
      correo: tu.correo || existing?.correo || `${tu.id}@klock.local`,
      telefono: tu.telefono ?? existing?.telefono,
      cargo: cargoFor(role, tu.cargo),
      role,
      activa: tu.activa !== false,
    }
    if (existing) {
      const next: User = { ...existing, ...base, companyId: company.id, externalUserId: tu.id }
      const changed = (Object.keys(base) as Array<keyof typeof base>).some((k) => existing[k] !== next[k])
        || existing.externalUserId !== tu.id || existing.companyId !== company.id
      return changed ? updateUser(next) : existing
    }
    return createUser({ ...base, companyId: company.id, externalUserId: tu.id, createdAt: new Date().toISOString() })
  })().finally(() => upserting.delete(key))
  upserting.set(key, p)
  return p
}

/**
 * Trae a Horarios a TODOS los empleados de la empresa de turnos (para poder
 * asignarlos como docentes) y desactiva los que ya no existen o están
 * inactivos en turnos. No toca alumnos ni usuarios creados a mano.
 */
export async function syncStaffFromTurnos(company: Company): Promise<void> {
  if (!company.externalId) return
  const staff = (await turnosUsersOfCompany(company.externalId)).filter((u) => u.role !== 'estudiante' && u.numeroDocumento)
  const activeIds = new Set(staff.filter((u) => u.activa !== false).map((u) => u.id))
  for (const tu of staff) await upsertStaffUser(company, tu)
  const db = await readDatabase()
  for (const u of db.users) {
    if (u.companyId !== company.id || !u.externalUserId || u.role === 'estudiante') continue
    if (!activeIds.has(u.externalUserId) && u.activa !== false) await updateUser({ ...u, activa: false })
  }
}

/**
 * Empleado de turnos que entra por el enlace de Horarios con su documento:
 * solo si su empresa ya está vinculada a Horarios (alguien la abrió desde
 * turnos) y su usuario y empresa están activos. Devuelve su usuario de Horarios.
 */
export async function staffUserForDocument(doc: string): Promise<User | null> {
  const db = await readDatabase()
  for (const tu of await turnosUsersByDocument(doc)) {
    if (tu.activa === false || tu.role === 'estudiante') continue
    const company = db.companies.find((c) => c.externalId === tu.companyId)
    if (!company || company.activa === false) continue
    const tc = await readTurnosCompany(tu.companyId)
    if (tc && tc.activa === false) continue
    return upsertStaffUser(company, tu)
  }
  return null
}
