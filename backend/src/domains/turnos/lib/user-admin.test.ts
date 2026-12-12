import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canManageUsers, checkAccessEdit, checkRoleChange, checkStatusChange, publicUser } from './user-admin.js'

const admin = { id: 'a1', role: 'admin' as const, activa: true }
const admin2 = { id: 'a2', role: 'admin' as const, activa: true }
const sup = { id: 's1', role: 'supervisor' as const, activa: true }
const op = { id: 'o1', role: 'operativo' as const, activa: true }

test('quién puede administrar usuarios', () => {
  assert.equal(canManageUsers({ role: 'admin' }, []), true)
  assert.equal(canManageUsers({ role: 'supervisor' }, ['dashboard']), false)
  assert.equal(canManageUsers({ role: 'operativo' }, ['editar-empleados']), true)
  assert.equal(canManageUsers({ role: 'supervisor' }, ['eliminar-empleados']), true)
})

test('reglas de activar/desactivar', () => {
  assert.equal(checkStatusChange({ actor: admin, target: op, activa: false, activeAdmins: 1 }).ok, true)
  // nadie se desactiva a sí mismo
  assert.equal(checkStatusChange({ actor: admin, target: admin, activa: false, activeAdmins: 2 }).ok, false)
  // un no-admin con permisos no toca a un admin
  assert.equal(checkStatusChange({ actor: sup, target: admin, activa: false, activeAdmins: 2 }).ok, false)
  // un admin puede desactivar a otro admin si queda alguno activo
  assert.equal(checkStatusChange({ actor: admin, target: admin2, activa: false, activeAdmins: 2 }).ok, true)
  // nunca el último admin activo (ni el root)
  const r = checkStatusChange({ actor: 'root', target: admin2, activa: false, activeAdmins: 1 })
  assert.equal(r.ok, false)
  assert.equal(r.ok === false && r.status, 409)
  // reactivar siempre se permite
  assert.equal(checkStatusChange({ actor: 'root', target: { ...admin2, activa: false }, activa: true, activeAdmins: 0 }).ok, true)
})

test('publicUser quita datos sensibles', () => {
  const u = publicUser({
    id: 'u', companyId: 'c', nombreCompleto: 'X', tipoDocumento: 'CC', numeroDocumento: '1', correo: 'x@x', cargo: 'Op',
    role: 'operativo', activa: undefined as unknown as boolean, createdAt: '',
    passwordHash: 'secret', faceDescriptor: [1, 2, 3], biometric: { credentials: [] } as never,
    faceProfile: { faceDescriptors: [{ descriptor: [1], registeredAt: '' }], estado: 'activo' } as never,
  })
  assert.equal('passwordHash' in u, false)
  assert.equal('faceDescriptor' in u, false)
  assert.equal('biometric' in u, false)
  assert.equal('faceProfile' in u, false)
  assert.equal(u.tienePassword, true)
  assert.equal(u.faceRegistered, true)
  assert.equal(u.faceEstado, 'activo')
  assert.equal(u.activa, true) // ausente cuenta como activo
})

test('cambio de rol: rol inválido, propio rol, último admin y mismo rol', () => {
  const base = { actor: admin, companyType: 'empresa' as const, activeAdmins: 2 }
  // rol que no existe para el tipo de empresa
  const bad = checkRoleChange({ ...base, target: op, newRole: 'docente' })
  assert.equal(bad.ok === false && bad.code, 'INVALID_ROLE')
  assert.equal(bad.ok === false && bad.status, 400)
  assert.equal(checkRoleChange({ ...base, target: op, newRole: 'superman' }).ok, false)
  assert.equal(checkRoleChange({ ...base, target: op, newRole: undefined }).ok, false)
  // en academia sí vale docente y no vale supervisor
  assert.equal(checkRoleChange({ ...base, companyType: 'academia', target: op, newRole: 'docente' }).ok, true)
  assert.equal(checkRoleChange({ ...base, companyType: 'academia', target: op, newRole: 'supervisor' }).ok, false)
  // cambio normal
  const ok = checkRoleChange({ ...base, target: op, newRole: 'supervisor' })
  assert.deepEqual(ok, { ok: true, changed: true })
  // el mismo rol no cambia nada (aunque sea uno mismo o el último admin)
  assert.deepEqual(checkRoleChange({ ...base, actor: admin, target: admin, newRole: 'admin', activeAdmins: 1 }), { ok: true, changed: false })
  // nadie cambia su propio rol
  const self = checkRoleChange({ ...base, target: admin, newRole: 'operativo' })
  assert.equal(self.ok === false && self.code, 'SELF_ROLE')
  assert.equal(self.ok === false && self.status, 403)
  // no se degrada al último admin activo
  const last = checkRoleChange({ ...base, target: admin2, newRole: 'operativo', activeAdmins: 1 })
  assert.equal(last.ok === false && last.code, 'LAST_ADMIN')
  assert.equal(last.ok === false && last.status, 409)
  // con otro admin activo sí se puede
  assert.equal(checkRoleChange({ ...base, target: admin2, newRole: 'operativo', activeAdmins: 2 }).ok, true)
  // root puede cambiar roles pero tampoco deja la empresa sin admin
  assert.equal(checkRoleChange({ ...base, actor: 'root', target: admin2, newRole: 'operativo', activeAdmins: 1 }).ok, false)
})

test('PUT access: solo admin, no a uno mismo ni a otro admin', () => {
  assert.equal(checkAccessEdit({ actor: admin, target: op }).ok, true)
  assert.equal(checkAccessEdit({ actor: admin, target: sup }).ok, true)
  const f = checkAccessEdit({ actor: sup, target: op })
  assert.equal(f.ok === false && f.code, 'FORBIDDEN')
  const s = checkAccessEdit({ actor: admin, target: admin })
  assert.equal(s.ok === false && s.code, 'SELF_EDIT')
  const t = checkAccessEdit({ actor: admin, target: admin2 })
  assert.equal(t.ok === false && t.code, 'TARGET_IS_ADMIN')
  assert.equal(t.ok === false && t.status, 409)
})
