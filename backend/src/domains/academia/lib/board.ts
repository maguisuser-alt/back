/**
 * Tablero de publicaciones por grupo (Horarios).
 *
 * Cada grupo académico tiene su tablero: avisos, tareas, cambios de horario o
 * material. Lo leen los integrantes del grupo (alumnos inscritos y docentes) y
 * el personal de la institución; publican el admin, el supervisor y los
 * docentes del grupo. Editar o borrar: el autor o el admin. Fijar: admin,
 * supervisor o docente del grupo.
 */
import type { AcademicGroup } from '../types.js'
import { isTeacherOfGroup } from './security.js'

export type BoardPostTipo = 'aviso' | 'tarea' | 'material' | 'cambio-horario'
export const BOARD_TIPOS: readonly BoardPostTipo[] = ['aviso', 'tarea', 'material', 'cambio-horario']

export type BoardPost = {
  id: string
  companyId: string
  groupId: string
  tipo: BoardPostTipo
  titulo: string
  contenido: string
  enlace?: string
  /** Fecha límite (tareas), AAAA-MM-DD. */
  fechaLimite?: string
  fijado: boolean
  autorId: string
  autorNombre: string
  autorRole: string
  createdAt: string
  updatedAt: string
}

type Who = { userId: string; role: string }
type GroupLike = Pick<AcademicGroup, 'docenteUserId' | 'docentes' | 'estudianteUserIds'>

export function canReadBoard(group: GroupLike, who: Who): boolean {
  if (who.role === 'admin' || who.role === 'supervisor' || who.role === 'root') return true
  if (who.role === 'docente') return isTeacherOfGroup(group, who.userId)
  return (group.estudianteUserIds ?? []).includes(who.userId)
}

export function canPostBoard(group: GroupLike, who: Who): boolean {
  if (who.role === 'admin' || who.role === 'supervisor') return true
  return who.role === 'docente' && isTeacherOfGroup(group, who.userId)
}

export function canEditPost(post: Pick<BoardPost, 'autorId'>, who: Who): boolean {
  return who.role === 'admin' || post.autorId === who.userId
}

export const BOARD_LIMITS = { titulo: 120, contenido: 4000, enlace: 500 } as const

export type BoardInput = { tipo?: unknown; titulo?: unknown; contenido?: unknown; enlace?: unknown; fechaLimite?: unknown; fijado?: unknown }
export type BoardDraft = { tipo: BoardPostTipo; titulo: string; contenido: string; enlace?: string; fechaLimite?: string; fijado?: boolean }

/** Valida y limpia lo que llega del cliente. `partial` = edición (todo opcional). */
export function parseBoardInput(body: BoardInput, partial = false): { ok: true; value: Partial<BoardDraft> } | { ok: false; message: string } {
  const out: Partial<BoardDraft> = {}
  if (body.tipo !== undefined) {
    if (!BOARD_TIPOS.includes(body.tipo as BoardPostTipo)) return { ok: false, message: 'Tipo de publicación no válido.' }
    out.tipo = body.tipo as BoardPostTipo
  } else if (!partial) out.tipo = 'aviso'
  for (const k of ['titulo', 'contenido'] as const) {
    const v = body[k]
    if (v === undefined) { if (!partial) return { ok: false, message: k === 'titulo' ? 'Escribe un título.' : 'Escribe el contenido.' }; continue }
    if (typeof v !== 'string' || !v.trim()) return { ok: false, message: k === 'titulo' ? 'Escribe un título.' : 'Escribe el contenido.' }
    if (v.trim().length > BOARD_LIMITS[k]) return { ok: false, message: `El ${k === 'titulo' ? 'título' : 'contenido'} supera ${BOARD_LIMITS[k]} caracteres.` }
    out[k] = v.trim()
  }
  if (body.enlace !== undefined && body.enlace !== null && body.enlace !== '') {
    if (typeof body.enlace !== 'string' || body.enlace.length > BOARD_LIMITS.enlace || !/^https?:\/\/\S+$/i.test(body.enlace.trim())) {
      return { ok: false, message: 'El enlace debe empezar por http:// o https://.' }
    }
    out.enlace = body.enlace.trim()
  } else if (body.enlace === '' || body.enlace === null) out.enlace = undefined
  if (body.fechaLimite !== undefined && body.fechaLimite !== null && body.fechaLimite !== '') {
    if (typeof body.fechaLimite !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.fechaLimite)) return { ok: false, message: 'Fecha límite no válida.' }
    out.fechaLimite = body.fechaLimite
  } else if (body.fechaLimite === '' || body.fechaLimite === null) out.fechaLimite = undefined
  if (body.fijado !== undefined) out.fijado = body.fijado === true
  return { ok: true, value: out }
}

/** Orden del tablero: fijadas primero, luego las más recientes. */
export function sortBoard<T extends Pick<BoardPost, 'fijado' | 'createdAt'>>(posts: T[]): T[] {
  return [...posts].sort((a, b) => Number(b.fijado) - Number(a.fijado) || b.createdAt.localeCompare(a.createdAt))
}
