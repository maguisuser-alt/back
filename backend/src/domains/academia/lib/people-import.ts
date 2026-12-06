/**
 * A3 — Validación de la importación masiva de alumnos (lógica pura, sin BD).
 * El frontend solo convierte texto en filas; TODA la validación ocurre aquí.
 */
import type { Acudiente } from '../types.js'
import { isValidEmail, normalizePhone, parseFechaNacimiento, sanitizeAcudiente } from './student-contact.js'

export const MAX_IMPORT_ROWS = 500

export type ImportRowInput = {
  fila?: number
  nombreCompleto?: unknown
  tipoDocumento?: unknown
  numeroDocumento?: unknown
  correo?: unknown
  telefono?: unknown
  codigo?: unknown
  fechaNacimiento?: unknown
  acudiente?: unknown
}

export type ImportFieldError = { campo: string; mensaje: string }

/** Datos limpios listos para crear el alumno. */
export type ImportClean = {
  nombreCompleto: string
  tipoDocumento: string
  numeroDocumento: string
  correo: string
  telefono?: string
  codigo?: string
  fechaNacimiento?: string
  acudiente?: Acudiente
}

export type ImportRowResult =
  | { fila: number; estado: 'valida'; data: ImportClean }
  | { fila: number; estado: 'existente'; userId: string; mensaje: string }
  | { fila: number; estado: 'error'; errores: ImportFieldError[] }

const TIPOS: Record<string, string> = {
  cc: 'CC', 'cedula': 'CC', 'cedula de ciudadania': 'CC', 'cedula ciudadania': 'CC',
  ti: 'TI', 'tarjeta de identidad': 'TI', 'tarjeta identidad': 'TI',
  ce: 'CE', 'cedula de extranjeria': 'CE', 'cedula extranjeria': 'CE',
  pa: 'PA', pasaporte: 'PA',
  rc: 'RC', 'registro civil': 'RC', 'registro civil de nacimiento': 'RC',
  ppt: 'PPT', 'permiso por proteccion temporal': 'PPT', 'permiso de proteccion temporal': 'PPT',
}

const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')

/** "Tarjeta de identidad" → "TI". Vacío → "CC". Desconocido → null. */
export function normalizeTipoDocumento(value: unknown): string | null {
  const v = sinTildes(String(value ?? '').trim().toLowerCase()).replace(/\./g, '').replace(/\s+/g, ' ')
  if (!v) return 'CC'
  return TIPOS[v] ?? null
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim())

/** Valida la forma del cuerpo de la petición. Devuelve el mensaje de error o null. */
export function checkImportPayload(personas: unknown): string | null {
  if (!Array.isArray(personas) || personas.length === 0) return 'Envía al menos una persona en "personas".'
  if (personas.length > MAX_IMPORT_ROWS) return `Máximo ${MAX_IMPORT_ROWS} filas por importación (llegaron ${personas.length}).`
  return null
}

/**
 * Valida las filas.
 *  - existingByDoc: documento → userId de personas que ya existen en la institución.
 *  - existingByEmail: correo (minúsculas) → userId.
 */
export function validateImportRows(
  rows: ImportRowInput[],
  existingByDoc: Map<string, string>,
  existingByEmail: Map<string, string>,
  hoyISO = new Date().toISOString().slice(0, 10),
): ImportRowResult[] {
  const vistosDoc = new Map<string, number>()
  const vistosCorreo = new Map<string, number>()
  return rows.map((r, i) => {
    const fila = Number.isFinite(Number(r?.fila)) && Number(r.fila) > 0 ? Math.trunc(Number(r.fila)) : i + 1
    const errores: ImportFieldError[] = []
    const nombre = str(r?.nombreCompleto).replace(/\s+/g, ' ')
    if (!nombre) errores.push({ campo: 'nombreCompleto', mensaje: 'Falta el nombre.' })
    else if (nombre.length < 2 || nombre.length > 120) errores.push({ campo: 'nombreCompleto', mensaje: 'El nombre debe tener entre 2 y 120 caracteres.' })

    const doc = str(r?.numeroDocumento).replace(/\./g, '')
    if (!doc) errores.push({ campo: 'numeroDocumento', mensaje: 'Falta el número de documento.' })
    else if (!/^[0-9A-Za-z-]{5,20}$/.test(doc)) errores.push({ campo: 'numeroDocumento', mensaje: 'Documento no válido (5 a 20 letras, números o guiones, sin espacios).' })

    const tipo = normalizeTipoDocumento(r?.tipoDocumento)
    if (!tipo) errores.push({ campo: 'tipoDocumento', mensaje: 'Tipo de documento no reconocido (usa CC, TI, CE, PA, RC o PPT).' })

    const correo = str(r?.correo).toLowerCase()
    if (correo && !isValidEmail(correo)) errores.push({ campo: 'correo', mensaje: 'Correo no válido.' })

    let telefono: string | undefined
    if (str(r?.telefono)) {
      const t = normalizePhone(r.telefono)
      if (!t) errores.push({ campo: 'telefono', mensaje: 'Teléfono no válido.' })
      else telefono = t
    }

    let fechaNacimiento: string | undefined
    if (str(r?.fechaNacimiento)) {
      const f = parseFechaNacimiento(r.fechaNacimiento, hoyISO)
      if (!f) errores.push({ campo: 'fechaNacimiento', mensaje: 'Fecha de nacimiento no válida (AAAA-MM-DD).' })
      else fechaNacimiento = f
    }

    const acu = sanitizeAcudiente(r?.acudiente)
    if (acu.error) errores.push({ campo: acu.campo ?? 'acudiente', mensaje: acu.error })

    // Duplicados dentro del mismo archivo (el error va en la segunda aparición).
    if (doc) {
      const prev = vistosDoc.get(doc)
      if (prev !== undefined) errores.push({ campo: 'numeroDocumento', mensaje: `Documento repetido en la fila ${prev}.` })
      else vistosDoc.set(doc, fila)
    }
    if (correo && isValidEmail(correo)) {
      const prev = vistosCorreo.get(correo)
      if (prev !== undefined) errores.push({ campo: 'correo', mensaje: `Correo repetido en la fila ${prev}.` })
      else vistosCorreo.set(correo, fila)
    }

    const existenteId = doc ? existingByDoc.get(doc) : undefined
    // Correo que ya usa OTRA persona de la institución.
    if (correo) {
      const duenoCorreo = existingByEmail.get(correo)
      if (duenoCorreo && duenoCorreo !== existenteId) errores.push({ campo: 'correo', mensaje: 'Ese correo ya lo usa otra persona de la institución.' })
    }

    if (errores.length) return { fila, estado: 'error', errores }
    if (existenteId) return { fila, estado: 'existente', userId: existenteId, mensaje: 'Ya existe con ese documento: no se modifica; se agrega al grupo si eliges uno.' }

    const data: ImportClean = { nombreCompleto: nombre, tipoDocumento: tipo!, numeroDocumento: doc, correo }
    if (telefono) data.telefono = telefono
    const codigo = str(r?.codigo).slice(0, 120)
    if (codigo) data.codigo = codigo
    if (fechaNacimiento) data.fechaNacimiento = fechaNacimiento
    if (acu.value) data.acudiente = acu.value
    return { fila, estado: 'valida', data }
  })
}
