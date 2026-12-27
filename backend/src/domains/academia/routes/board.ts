/**
 * Tablero de publicaciones por grupo (lib/board.ts).
 *
 *   GET    /api/board?groupId=      publicaciones del grupo, o de todos los grupos que la persona ve
 *   POST   /api/board               { groupId, tipo, titulo, contenido, enlace?, fechaLimite?, fijado? }
 *   PATCH  /api/board/:id           cambios parciales (autor o admin; fijar: quien puede publicar)
 *   DELETE /api/board/:id           autor o admin
 */
import { Router } from 'express'
import { nanoid } from 'nanoid'
import { requireAuth } from '../middleware/auth.js'
import { requireCompanyType } from '../lib/access.js'
import { connectMongo } from '../lib/mongodb.js'
import { companyOf, findGroup, findUserLite, listCompanyGroups } from '../lib/scoped-read.js'
import { canEditPost, canPostBoard, canReadBoard, parseBoardInput, sortBoard, type BoardPost } from '../lib/board.js'

export const boardRouter = Router()
boardRouter.use(requireAuth)
boardRouter.use(requireCompanyType('academia'))

let indexed = false
async function postsCol() {
  const col = (await connectMongo()).collection<BoardPost>('boardPosts')
  if (!indexed) {
    indexed = true
    void col.createIndex({ companyId: 1, groupId: 1, createdAt: -1 }).catch(() => { indexed = false })
  }
  return col
}

async function ctx(req: Parameters<Parameters<typeof boardRouter.get>[1]>[0]) {
  const a = req.authUser!
  const me = await findUserLite(a.userId)
  return { who: { userId: a.userId, role: a.role }, companyId: companyOf(me, a.companyId), name: (me as { nombreCompleto?: string } | null)?.nombreCompleto ?? 'Usuario' }
}

boardRouter.get('/', async (req, res, next) => {
  try {
    const { who, companyId } = await ctx(req)
    const groups = (await listCompanyGroups(companyId)).filter((g) => canReadBoard(g, who))
    const groupId = typeof req.query.groupId === 'string' ? req.query.groupId : ''
    const visible = groupId ? groups.filter((g) => g.id === groupId) : groups
    if (groupId && !visible.length) { res.status(404).json({ message: 'El grupo no existe o no perteneces a él.' }); return }
    const names = new Map(visible.map((g) => [g.id, g.nombre]))
    const posts = await (await postsCol())
      .find({ companyId, groupId: { $in: [...names.keys()] } }, { projection: { _id: 0 } })
      .sort({ createdAt: -1 }).limit(200).toArray()
    res.json(sortBoard(posts as BoardPost[]).map((p) => ({
      ...p,
      groupNombre: names.get(p.groupId) ?? '',
      puedeEditar: canEditPost(p, who),
      puedeFijar: canPostBoard(groups.find((g) => g.id === p.groupId)!, who),
    })))
  } catch (e) { next(e) }
})

boardRouter.post('/', async (req, res, next) => {
  try {
    const { who, companyId, name } = await ctx(req)
    const group = await findGroup(String(req.body?.groupId ?? ''), companyId)
    if (!group) { res.status(404).json({ message: 'El grupo no existe.' }); return }
    if (!canPostBoard(group, who)) { res.status(403).json({ code: 'BOARD_FORBIDDEN', message: 'Solo el admin, el supervisor o los docentes del grupo publican en su tablero.' }); return }
    const v = parseBoardInput(req.body ?? {})
    if (!v.ok) { res.status(400).json({ message: v.message }); return }
    const now = new Date().toISOString()
    const post: BoardPost = {
      id: `post-${nanoid(10)}`, companyId, groupId: group.id,
      tipo: v.value.tipo!, titulo: v.value.titulo!, contenido: v.value.contenido!,
      ...(v.value.enlace ? { enlace: v.value.enlace } : {}),
      ...(v.value.fechaLimite ? { fechaLimite: v.value.fechaLimite } : {}),
      fijado: v.value.fijado === true,
      autorId: who.userId, autorNombre: name, autorRole: who.role,
      createdAt: now, updatedAt: now,
    }
    await (await postsCol()).insertOne({ ...post })
    res.status(201).json({ ...post, groupNombre: group.nombre, puedeEditar: true, puedeFijar: true })
  } catch (e) { next(e) }
})

boardRouter.patch('/:id', async (req, res, next) => {
  try {
    const { who, companyId } = await ctx(req)
    const col = await postsCol()
    const post = await col.findOne({ id: String(req.params.id), companyId }, { projection: { _id: 0 } }) as BoardPost | null
    if (!post) { res.status(404).json({ message: 'La publicación no existe.' }); return }
    const group = await findGroup(post.groupId, companyId)
    const v = parseBoardInput(req.body ?? {}, true)
    if (!v.ok) { res.status(400).json({ message: v.message }); return }
    const onlyPin = Object.keys(req.body ?? {}).every((k) => k === 'fijado')
    const allowed = onlyPin ? (group && canPostBoard(group, who)) || canEditPost(post, who) : canEditPost(post, who)
    if (!allowed) { res.status(403).json({ code: 'BOARD_FORBIDDEN', message: 'Solo el autor o el admin pueden cambiar esta publicación.' }); return }
    const set: Record<string, unknown> = { updatedAt: new Date().toISOString() }
    const unset: Record<string, ''> = {}
    for (const [k, val] of Object.entries(v.value)) {
      if (val === undefined) { if (k in (req.body ?? {})) unset[k] = '' } else set[k] = val
    }
    await col.updateOne({ id: post.id, companyId }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
    const updated = await col.findOne({ id: post.id, companyId }, { projection: { _id: 0 } }) as BoardPost
    res.json({ ...updated, groupNombre: group?.nombre ?? '', puedeEditar: canEditPost(updated, who), puedeFijar: Boolean(group && canPostBoard(group, who)) })
  } catch (e) { next(e) }
})

boardRouter.delete('/:id', async (req, res, next) => {
  try {
    const { who, companyId } = await ctx(req)
    const col = await postsCol()
    const post = await col.findOne({ id: String(req.params.id), companyId }, { projection: { _id: 0 } }) as BoardPost | null
    if (!post) { res.status(404).json({ message: 'La publicación no existe.' }); return }
    if (!canEditPost(post, who)) { res.status(403).json({ code: 'BOARD_FORBIDDEN', message: 'Solo el autor o el admin pueden borrar esta publicación.' }); return }
    await col.deleteOne({ id: post.id, companyId })
    res.status(204).end()
  } catch (e) { next(e) }
})
