import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canEditPost, canPostBoard, canReadBoard, parseBoardInput, sortBoard } from './board.js'

const group = { docenteUserId: 'doc1', docentes: [{ docenteUserId: 'doc2', docenteNombre: '', subjectId: '', subjectNombre: '' }], estudianteUserIds: ['est1'] }

test('tablero: quién lee y quién publica', () => {
  assert.equal(canReadBoard(group, { userId: 'est1', role: 'estudiante' }), true)
  assert.equal(canReadBoard(group, { userId: 'est9', role: 'estudiante' }), false, 'alumno de otro grupo')
  assert.equal(canReadBoard(group, { userId: 'doc2', role: 'docente' }), true, 'docente secundario')
  assert.equal(canReadBoard(group, { userId: 'doc9', role: 'docente' }), false)
  assert.equal(canReadBoard(group, { userId: 'x', role: 'supervisor' }), true)
  assert.equal(canPostBoard(group, { userId: 'est1', role: 'estudiante' }), false)
  assert.equal(canPostBoard(group, { userId: 'doc1', role: 'docente' }), true)
  assert.equal(canPostBoard(group, { userId: 'doc9', role: 'docente' }), false)
  assert.equal(canPostBoard(group, { userId: 'a', role: 'admin' }), true)
  assert.equal(canEditPost({ autorId: 'doc1' }, { userId: 'doc1', role: 'docente' }), true)
  assert.equal(canEditPost({ autorId: 'doc1' }, { userId: 'doc2', role: 'docente' }), false)
  assert.equal(canEditPost({ autorId: 'doc1' }, { userId: 'a', role: 'admin' }), true)
})

test('tablero: validación', () => {
  const ok = parseBoardInput({ titulo: '  Examen  ', contenido: 'Traer calculadora', tipo: 'tarea', fechaLimite: '2027-01-15', enlace: 'https://x.co/a' })
  assert.ok(ok.ok && ok.value.titulo === 'Examen' && ok.value.tipo === 'tarea' && ok.value.fechaLimite === '2027-01-15')
  assert.equal(parseBoardInput({ contenido: 'x' }).ok, false, 'falta título')
  assert.equal(parseBoardInput({ titulo: 'a', contenido: 'b', tipo: 'otro' }).ok, false)
  assert.equal(parseBoardInput({ titulo: 'a', contenido: 'b', enlace: 'javascript:alert(1)' }).ok, false)
  assert.equal(parseBoardInput({ titulo: 'a', contenido: 'b', fechaLimite: '15/01/2027' }).ok, false)
  assert.equal(parseBoardInput({ titulo: 'a'.repeat(121), contenido: 'b' }).ok, false)
  const def = parseBoardInput({ titulo: 'a', contenido: 'b' })
  assert.ok(def.ok && def.value.tipo === 'aviso')
  const partial = parseBoardInput({ fijado: true }, true)
  assert.ok(partial.ok && partial.value.fijado === true && partial.value.titulo === undefined)
})

test('tablero: fijadas primero y luego las recientes', () => {
  const s = sortBoard([
    { id: 'a', fijado: false, createdAt: '2026-12-03' },
    { id: 'b', fijado: true, createdAt: '2026-12-01' },
    { id: 'c', fijado: false, createdAt: '2026-12-05' },
  ])
  assert.deepEqual(s.map((p) => p.id), ['b', 'c', 'a'])
})
