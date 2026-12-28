import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SETTINGS_SPEC, buildSettingsUpdate, validateSettingsPatch, sameModuleSet, isValidTimezone,
  type SettingsPatchError, type SettingsPatchPlan,
} from './company-settings.ts'

const ALL = ['dashboard', 'biometria-facial', 'geolocalizacion', 'horas-extras-recargos', 'facturacion', 'teletrabajo', 'whatsapp-turnos', 'trazabilidad']
const empresa = { tipo: 'empresa' as const, modules: ALL, current: { requireBiometric: true, recargoNocturno: 35, billingRateDefault: null as never } }
const academia = { tipo: 'academia' as const, modules: ['dashboard', 'informes'], current: {} }

const ok = (r: SettingsPatchPlan | SettingsPatchError): SettingsPatchPlan => { assert.equal(r.ok, true, JSON.stringify(r)); return r as SettingsPatchPlan }
const err = (r: SettingsPatchPlan | SettingsPatchError): SettingsPatchError => { assert.equal(r.ok, false); return r as SettingsPatchError }

test('el cuerpo exacto de TurnSwapPanel es válido y solo escribe settings.permitirPermutaTurnos', () => {
  const plan = ok(validateSettingsPatch({ settings: { permitirPermutaTurnos: true } }, empresa))
  assert.deepEqual(plan.$set, { permitirPermutaTurnos: true })
  assert.deepEqual(buildSettingsUpdate(plan), { $set: { 'settings.permitirPermutaTurnos': true } })
  assert.deepEqual(plan.ignoredKeys, [])
})

test('cuerpo vacío o sin cambios: plan vacío y sin update', () => {
  assert.equal(buildSettingsUpdate(ok(validateSettingsPatch(undefined, empresa))), null)
  assert.equal(buildSettingsUpdate(ok(validateSettingsPatch({}, empresa))), null)
  // mismo valor que el guardado: no cuenta como cambio (no se audita)
  const same = ok(validateSettingsPatch({ settings: { recargoNocturno: 35 } }, empresa))
  assert.deepEqual(same.changes, [])
  assert.equal(buildSettingsUpdate(same), null)
})

test('cada clave numérica: límites válidos y valores fuera de rango (400 INVALID_SETTING con details.key)', () => {
  const cases: Array<[string, unknown[], unknown[]]> = [
    ['allowAutoCloseMinutes', [0, 1440, 30], [-1, 1441, 1.5, '30', NaN]],
    ['autoCloseGraceMinutes', [0, 1440], [-1, 1441]],
    ['defaultConfirmHoursLimit', [0, 168, 2.5], [-0.1, 168.1]],
    ['billingRateDefault', [0, 10_000_000], [-1, 10_000_001]],
    ['recargoNocturno', [0, 300], [-1, 301]],
    ['recargoFestivo', [0, 300], [301]],
    ['recargoDominical', [0, 300], [301]],
    ['nocturnoInicioHora', [0, 23], [-1, 24, 1.5]],
    ['nocturnoFinHora', [0, 23], [24]],
    ['jornadaOrdinaria', [1, 8, 7.5, 24], [0.5, 25, 8.25]],
    ['recordatorioMinutosAntes', [0, 1440], [1441]],
  ]
  for (const [key, good, bad] of cases) {
    for (const v of good) ok(validateSettingsPatch({ settings: { [key]: v } }, { ...empresa, current: {} }))
    for (const v of bad) {
      const e = err(validateSettingsPatch({ settings: { [key]: v } }, empresa))
      assert.equal(e.status, 400, `${key}=${String(v)}`)
      assert.equal(e.code, 'INVALID_SETTING')
      assert.equal((e.details as { key: string }).key, key)
    }
  }
})

test('claves de academia: rangos y rechazo en empresa', () => {
  const cases: Array<[string, unknown[], unknown[]]> = [
    ['maxInasistenciaPorcentaje', [0, 100], [-1, 101]],
    ['duracionBloque', [5, 240], [4, 241]],
    ['alertaFaltasConsecutivas', [1, 30], [0, 31]],
    ['toleranciaIngresoMin', [0, 120], [121]],
    ['maxTardanzaSinFaltaMin', [0, 240], [241]],
  ]
  for (const [key, good, bad] of cases) {
    for (const v of good) ok(validateSettingsPatch({ settings: { [key]: v } }, academia))
    for (const v of bad) assert.equal(err(validateSettingsPatch({ settings: { [key]: v } }, academia)).code, 'INVALID_SETTING')
    // en una empresa del tipo "empresa" no está disponible
    assert.equal(err(validateSettingsPatch({ settings: { [key]: good[0] } }, empresa)).code, 'SETTING_NOT_AVAILABLE')
  }
  for (const key of ['requiereExcusaFormal', 'habilitarQrDinamico', 'requiereConfirmacionDocente']) {
    ok(validateSettingsPatch({ settings: { [key]: true } }, academia))
    assert.equal(err(validateSettingsPatch({ settings: { [key]: 'si' } }, academia)).code, 'INVALID_SETTING')
    assert.equal(err(validateSettingsPatch({ settings: { [key]: true } }, empresa)).status, 403)
  }
})

test('claves de empresa no disponibles en academia', () => {
  for (const key of ['permitirPermutaTurnos', 'jornadaOrdinaria', 'recargoNocturno', 'billingRateDefault']) {
    const e = err(validateSettingsPatch({ settings: { [key]: key === 'permitirPermutaTurnos' ? true : 8 } }, academia))
    assert.equal(e.status, 403)
    assert.equal(e.code, 'SETTING_NOT_AVAILABLE')
  }
})

test('booleanos: solo true/false', () => {
  for (const key of ['requirePhoto', 'requireBiometric', 'permitirPermutaTurnos', 'permitirTeletrabajo', 'habilitarLivenessDetection', 'requireLocationValidation']) {
    ok(validateSettingsPatch({ settings: { [key]: false } }, { ...empresa, current: { requireBiometric: true } }))
    assert.equal(err(validateSettingsPatch({ settings: { [key]: 'true' } }, empresa)).code, 'INVALID_SETTING')
    assert.equal(err(validateSettingsPatch({ settings: { [key]: 1 } }, empresa)).code, 'INVALID_SETTING')
  }
})

test('zona horaria: IANA válida o rechazo', () => {
  ok(validateSettingsPatch({ settings: { timezone: 'America/Bogota' } }, empresa))
  ok(validateSettingsPatch({ settings: { timezone: 'UTC' } }, empresa))
  for (const bad of ['Marte/Olympus', '', 123, 'x'.repeat(80), null]) {
    assert.equal(err(validateSettingsPatch({ settings: { timezone: bad } }, empresa)).code, 'INVALID_SETTING', String(bad))
  }
  assert.equal(isValidTimezone('Europe/Madrid'), true)
})

test('null: solo en campos opcionales y hace $unset únicamente si había valor', () => {
  const plan = ok(validateSettingsPatch({ settings: { recargoNocturno: null, billingRateDefault: null } }, empresa))
  assert.deepEqual(plan.$unset, ['recargoNocturno']) // billingRateDefault ya era null: no hay nada que quitar
  assert.deepEqual(buildSettingsUpdate(plan), { $unset: { 'settings.recargoNocturno': '' } })
  for (const key of ['requireBiometric', 'requirePhoto', 'timezone', 'allowAutoCloseMinutes', 'defaultConfirmHoursLimit', 'requireLocationValidation']) {
    const e = err(validateSettingsPatch({ settings: { [key]: null } }, empresa))
    assert.equal(e.code, 'INVALID_SETTING')
    assert.equal((e.details as { reason: string }).reason, 'required')
  }
})

test('módulo apagado: 403 SETTING_NOT_AVAILABLE con key y module', () => {
  const sinModulos = { ...empresa, modules: ['dashboard'] }
  const casos: Array<[string, unknown, string]> = [
    ['requireBiometric', true, 'biometria-facial'], ['habilitarLivenessDetection', true, 'biometria-facial'],
    ['requireLocationValidation', true, 'geolocalizacion'], ['billingRateDefault', 10, 'facturacion'],
    ['recargoNocturno', 10, 'horas-extras-recargos'], ['recargoFestivo', 10, 'horas-extras-recargos'],
    ['recargoDominical', 10, 'horas-extras-recargos'], ['nocturnoInicioHora', 20, 'horas-extras-recargos'],
    ['nocturnoFinHora', 6, 'horas-extras-recargos'], ['permitirTeletrabajo', true, 'teletrabajo'],
    ['recordatorioMinutosAntes', 30, 'whatsapp-turnos'],
  ]
  for (const [key, value, module] of casos) {
    const e = err(validateSettingsPatch({ settings: { [key]: value } }, sinModulos))
    assert.equal(e.status, 403, key)
    assert.equal(e.code, 'SETTING_NOT_AVAILABLE')
    assert.deepEqual({ key: (e.details as any).key, module: (e.details as any).module }, { key, module })
  }
  // sin módulo no se puede ni limpiar con null
  assert.equal(err(validateSettingsPatch({ settings: { recargoNocturno: null } }, sinModulos)).status, 403)
  // las claves sin módulo siguen disponibles
  ok(validateSettingsPatch({ settings: { permitirPermutaTurnos: true, requirePhoto: false, jornadaOrdinaria: 8 } }, sinModulos))
})

test('trazabilidadSettings, branding y claves desconocidas van a ignoredKeys sin error', () => {
  const plan = ok(validateSettingsPatch({
    settings: { trazabilidadSettings: { sendEmail: true }, branding: { primaryColor: '#000' }, inventada: 1, __proto__x: 2, permitirPermutaTurnos: true },
  }, empresa))
  assert.deepEqual(plan.ignoredKeys.sort(), ['__proto__x', 'branding', 'inventada', 'trazabilidadSettings'].sort())
  assert.deepEqual(plan.$set, { permitirPermutaTurnos: true })
  // 'constructor' y 'toString' no se cuelan por el prototipo de la tabla
  const p2 = ok(validateSettingsPatch({ settings: JSON.parse('{"constructor":1,"toString":2,"__proto__":3}') }, empresa))
  assert.equal(p2.ignoredKeys.length >= 2, true)
  assert.deepEqual(p2.$set, {})
})

test('enabledModules: igual (en cualquier orden) se ignora; distinto es 403 ROOT_ONLY_FIELD', () => {
  ok(validateSettingsPatch({ enabledModules: [...ALL].reverse() }, empresa))
  ok(validateSettingsPatch({ enabledModules: [...ALL, ...ALL] }, empresa)) // repetidos
  for (const distinto of [[...ALL, 'academia'], ALL.slice(1), [], ['informes']]) {
    const e = err(validateSettingsPatch({ enabledModules: distinto }, empresa))
    assert.equal(e.status, 403)
    assert.equal(e.code, 'ROOT_ONLY_FIELD')
  }
  assert.equal(err(validateSettingsPatch({ enabledModules: 'todos' }, empresa)).code, 'INVALID_BODY')
  assert.equal(sameModuleSet(['a', 'b'], ['b', 'a']), true)
})

test('cuerpo inválido: 400 INVALID_BODY', () => {
  for (const body of ['texto', 5, [], { settings: 'x' }, { settings: [] }]) {
    assert.equal(err(validateSettingsPatch(body, empresa)).code, 'INVALID_BODY', JSON.stringify(body))
  }
})

test('atomicidad: un error en cualquier clave descarta todo el plan', () => {
  const e = err(validateSettingsPatch({ settings: { permitirPermutaTurnos: true, recargoNocturno: 999 } }, empresa))
  assert.equal(e.code, 'INVALID_SETTING')
  // el error no trae $set alguno: el router no escribe
  assert.equal('$set' in e, false)
})

test('la tabla cubre exactamente las claves del plan §5.1 y nadie escribe claves reservadas', () => {
  assert.deepEqual(Object.keys(SETTINGS_SPEC).sort(), [
    'allowAutoCloseMinutes', 'alertaFaltasConsecutivas', 'autoCloseGraceMinutes', 'billingRateDefault', 'defaultConfirmHoursLimit',
    'duracionBloque', 'habilitarLivenessDetection', 'habilitarQrDinamico', 'jornadaOrdinaria', 'maxInasistenciaPorcentaje',
    'maxTardanzaSinFaltaMin', 'nocturnoFinHora', 'nocturnoInicioHora', 'permitirPermutaTurnos', 'permitirTeletrabajo',
    'recargoDominical', 'recargoFestivo', 'recargoNocturno', 'recordatorioMinutosAntes', 'requireBiometric',
    'requireLocationValidation', 'requireLoginVerification', 'requirePhoto', 'requiereConfirmacionDocente', 'requiereExcusaFormal', 'timezone',
    'toleranciaIngresoMin',
  ].sort())
})
