# ADR 0008: `PATCH /settings` con lista blanca, validación por módulo y escritura puntual

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§4.2, §5.1)

## Contexto

`turnos/routes/settings.ts:50-52` mezcla en `company.settings` cualquier clave que llegue. `:55-59` deja que el admin reemplace `enabledModules`, que es una decisión del root. `updateCompany` (`lib/database.ts:173-177`) hace `$set` del documento completo, así que un PATCH puede revertir un cambio de módulos que el root haga en paralelo. Además, la ruta lee toda la base con `readDatabase()`. El único llamador es `TurnSwapPanel.tsx:149`, con `{ settings: { permitirPermutaTurnos: true } }`.

## Decisión

1. `SETTINGS_SPEC` (en `turnos/lib/company-settings.ts`) define, por clave, el tipo, el rango, si admite `null` (que hace `$unset`), el módulo requerido y el tipo de empresa. `validateSettingsPatch` es una función pura.
2. Se responde 400 `INVALID_SETTING` si un valor está fuera de rango y 403 `SETTING_NOT_AVAILABLE` si el módulo no está activo. En los dos casos **no se escribe nada**.
3. Las claves desconocidas y las reservadas (`trazabilidadSettings`, `branding`) se ignoran y se devuelven en `ignoredKeys`. Así se tolera a clientes más nuevos o más viejos durante el failover.
4. `enabledModules`: si llega igual al actual, se ignora; si llega distinto, 403 `ROOT_ONLY_FIELD`.
5. La escritura es un `updateOne` con `$set` y `$unset` de rutas `settings.<clave>` solamente, y la empresa se lee con `findOne`.
6. Cada cambio efectivo se audita en `configAudit` (ADR 0013).
7. La forma de la respuesta no cambia, y se le agregan `lastChange` e `ignoredKeys`.

## Alternativas

- **Rechazar las claves desconocidas con 400:** es más estricto, pero rompería clientes de versiones distintas durante el failover entre servidores.
- **Validar con un esquema genérico (zod o ajv):** sería una dependencia nueva. La tabla es pequeña y una función pura se prueba mejor.
- **Concurrencia optimista con versión del documento:** es excesiva para ajustes independientes. Por campo, gana la última escritura, y se acepta.

## Consecuencias

- Se cierra la escalada de módulos y la escritura perdida contra el root.
- La UI copia la tabla (`settings-spec.ts`) para ocultar campos. Una prueba de contrato compara las claves para que no diverjan.
- Un admin ya no puede guardar claves arbitrarias. No hay datos viejos que dependan de eso, porque solo existe un llamador.
