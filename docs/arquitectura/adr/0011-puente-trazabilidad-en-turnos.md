# ADR 0011: Puente de trazabilidad en turnos (`/turnos/api/settings/tracer-features`)

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§4.6–4.7, §7.3)

## Contexto

El admin de Klock debe poder cambiar los ajustes de trazabilidad desde Configuración y ver solo lo que el root permitió. El backend de trazabilidad no acepta el JWT de Klock salvo que el rol sea root (`trazabilidad/middleware/requireToken.ts:70-79`). Sus rutas reciben `companyId` en el cuerpo o en la query, y `PUT /settings/features` no comprueba el rol.

## Decisión

1. Se crean `GET` y `PUT /turnos/api/settings/tracer-features` dentro de `settingsRouter`, que ya exige `admin`. El `companyId` sale **siempre** de la sesión.
2. Se llama **en el mismo proceso**, sin HTTP: `readFeatureView(companyId)` (compartida con `GET /trazabilidad/api/settings/features`, para que los valores coincidan) y `applyAdminFeatures` → `applyFeaturesUpdate(…, isRoot=false)`, que pasa a estar exportada.
3. Solo se pueden editar las `ADMIN_TRACER_KEYS` (los grupos de `SettingsPage` de Tracer más `watermark*`). Las claves de `whatsappTrazabilidad`, `locationsEnabled`, `mfe*` y `operationTypesLimit` responden 403 `ROOT_ONLY_FEATURE`. Una clave no permitida responde 403 `FEATURE_NOT_ALLOWED`.
4. El `GET` devuelve en `features` **solo las claves permitidas**. La regla de ocultar queda en el contrato y no solo en la UI.
5. `emailTo` se valida en el puente (máximo 5 correos, cada uno ≤ 254 caracteres) y solo si `sendEmail` está permitido.
6. Se audita con `configAudit`. Klock refresca el iframe con el evento `trazabilidad:features-updated`, que ya existe.

## Alternativas

- **Que trazabilidad acepte el JWT de admin de Klock:** amplía la superficie de `requireToken` y de todas las rutas con `companyId` en el cuerpo. Se descarta.
- **Incrustar la pantalla de ajustes de Tracer en un iframe dentro de Configuración:** la UX sería inconsistente (autoguardado frente a barra de guardado, otro diseño), no se aplicaría la regla de ocultar en el contrato y habría doble autenticación.
- **Llamada HTTP de turnos a trazabilidad:** es el mismo proceso. Ya se descartó antes en `root.ts:16-29`.

## Consecuencias

- Hay dos UI (Tracer y Klock) sobre los mismos datos con semánticas idénticas, gracias a `readFeatureView`.
- Los cambios llegan a otros dispositivos con Tracer en menos de 60 s (sondeo). La caché de `whatsappUnified` del otro servidor tarda como máximo 30 s.
- La falta de control de rol en `PUT /trazabilidad/api/settings/features` sigue abierta y queda registrada como riesgo R6.
