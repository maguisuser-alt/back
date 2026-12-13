# ADR 0010: `company_settings` como fuente de verdad de trazabilidad y conservación de las preferencias del admin

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§3.3, §4.9–4.10, §5.2, §7.4)

## Contexto

Las funciones de trazabilidad viven en dos lugares:

- `companies.settings.trazabilidadSettings`, la copia que muestra el panel root (`root.ts:105,325-348`).
- `company_settings`, que es lo que usan Tracer y los procesos del servidor (`allowedFeatures` y los valores `doc[k]`).

La sincronización solo va del root a Tracer (`applyRootFeatures`). La rama root de `applyFeaturesUpdate` (`trazabilidad/routes/settings.ts:538-548`) escribe `doc[k] = body[k]` para **todas** las claves en cada guardado. Eso resetea las preferencias del admin aunque el root no haya tocado esa opción. Además, `emailTo` siempre viaja en el guardado del root y puede borrar el correo que puso el admin.

Hay lectores que usan el valor guardado y no el efectivo: `operations.ts:1510` (`sendEmail`) y `whatsapp-web.ts:232` (`whatsappUnified`).

## Decisión

1. **Fuente de verdad:** `company_settings` manda para `FEATURE_KEYS`, `operationTypesLimit` y `emailTo` (lo permitido y el valor). La copia en `companies` queda como **registro de las últimas decisiones del root** (compatibilidad y reversión), y sigue siendo la fuente para `mfe*`. `GET /root/companies` agrega `tracerState`, leído de `company_settings` con una sola consulta `$in`, y el panel root lo usa para pintar.
2. **Rama root por diferencia contra `allowed`:**
   - Al conceder: `doc[k] = adminPrefs[k] ?? true`.
   - Al mantener: no se toca `doc[k]`.
   - Al revocar: `doc[k] = false` (para los lectores crudos), y si `adminPrefs[k]` no existe se copia el `doc[k]` anterior.
   - Las claves que no llegan no se tocan.
3. **Rama admin:** escribe `doc[k]` y `adminPrefs[k]` solo en las claves permitidas. Las no permitidas ya no se escriben como `false`; el valor efectivo no cambia.
4. **`emailTo` del root:** solo se propaga si cambió respecto a la copia anterior en `companies`.
5. **Claves nuevas del root** (`locationsEnabled`, `watermark*`): se aceptan solo si llegan como booleanos, para que un panel viejo no las altere.

## Alternativas

- **Eliminar la copia de `companies`:** rompe `mfe*` y el panel root viejo, y complica la reversión. Se pospone.
- **Que el root deje de escribir `doc[k]` al revocar:** `sendEmail` y `whatsappUnified` seguirían activos en los procesos que leen el valor guardado. Se descarta.
- **Pasar todos los lectores al valor efectivo:** es lo correcto a largo plazo, pero cambia el comportamiento en datos legacy. Queda fuera de alcance.
- **Guardar las preferencias en un documento aparte:** una consulta más en cada lectura, para nada. Un campo en el mismo documento basta.

## Consecuencias

- El root ya no borra las elecciones del admin al guardar otras cosas, y revocar y volver a conceder recupera la preferencia.
- Si el admin tenía apagada una opción, sigue apagada cuando el root la vuelve a conceder. El panel root lo muestra con "Apagada por la empresa".
- Los documentos sin `adminPrefs` se comportan como hoy al conceder.
