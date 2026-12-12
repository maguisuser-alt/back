# ADR 0006: Permisos por usuario con `User.accessOverrides { grant, deny, levels }` sobre el cargo

- **Fecha:** 2026-12-12
- **Estado:** propuesta
- **Plan:** [../2026-12-12-turnos-solicitudes-permisos.md](../2026-12-12-turnos-solicitudes-permisos.md)

## Contexto

Los módulos de un usuario salen de su rol o del cargo (`Position.permissions` y `permissionLevels`), siempre con intersección con `company.enabledModules` (`turnos/lib/access.ts:86-179`). `trazabilidad` se fuerza a todos los usuarios si la empresa la tiene (`:106-111`, `:124-129`). No hay forma de dar o quitar un módulo, ni de fijar un nivel, a **una persona**.

`PATCH /users/:id` acepta `role` sin validarlo (`users.ts:265`): un admin puede degradarse a sí mismo o dejar la empresa sin admin.

Requisito: los usuarios sin cambios deben comportarse **exactamente** igual que hoy.

## Decisión

1. Campo opcional `User.accessOverrides = { grant?, deny?, levels?, version, updatedAt, updatedByUserId }`.
2. **Resolución** (solo para roles distintos de `admin`):
   - Base de hoy, más `grant ∩ companyModules`.
   - Menos `deny` y menos los módulos con `levels[m]='none'`.
   - Niveles de hoy, sustituidos por `levels[m]` cuando existe.
   - `deny` gana sobre el cargo, sobre `grant` y sobre los módulos globales (así se puede quitar trazabilidad).
   - Sin overrides, el resultado es idéntico al actual (prueba de "foto").
3. Se usan los niveles que ya existen, `none | view | edit | full`. No se crea `admin`.
4. **Los admin ignoran los overrides**, y el endpoint no permite editarlos (`409 TARGET_IS_ADMIN`) ni editarse a uno mismo (`403 SELF_EDIT`). Así nadie se escala y ningún override puede dejar a una empresa sin admin.
5. **Endpoints solo para admin:**
   - `GET /turnos/api/users/:id/access` (base, overrides, efectivos y acceso por producto).
   - `PUT /turnos/api/users/:id/access`: reemplaza los overrides. Si llega vacío, hace `$unset` y vuelve al cargo. Usa concurrencia optimista con `expectedVersion`.
   - Cada cambio se audita en la colección `accessAudit` (quién, a quién, antes, después y cuándo; sin IP).
   - Se invalidan las cachés.
6. Se endurece el cambio de rol en `PATCH /users/:id`: el rol debe ser válido para el tipo de empresa, nadie cambia su propio rol y no se puede degradar al último admin activo. También se audita.
7. La UI lee lo efectivo de `GET /auth/session`, que ya existe, se sincroniza en vivo y añade `accessOverridden`.

## Alternativas

- **Crear un cargo por persona:** ya se puede hacer, pero multiplica los cargos, mezcla tarifa (`valorHora`) con permisos y no permite quitar trazabilidad, porque es global.
- **Permisos por usuario que reemplazan al cargo** (lista completa por usuario): pierde la herencia. Si se cambia el cargo, el usuario queda desincronizado.
- **Roles o plantillas de permisos nuevos (O10):** es más potente, pero no cabe en 1–2 días. Los overrides son compatibles con añadir plantillas después.
- **Permitir overrides a los admin:** riesgo de bloquear a la empresa. Para limitar a un admin, se le cambia el rol.

## Consecuencias

- `resolveAllowedModules` y `resolvePermissionLevels` siguen siendo las únicas fuentes. Login, `/auth/session`, `canManageUsers` y el menú de Klock heredan el cambio sin tocarlos.
- Los niveles **siguen sin exigirse** en los endpoints de Klock (H11). Solo Tracer y Horarios los exigen, y solo los explícitos (ADR 0007).
- Un `grant` de un módulo que la empresa no tiene se guarda, pero no surte efecto hasta que root lo habilite. La UI lo indica.
- Si se revierte el backend, los overrides se ignoran y los usuarios vuelven a los permisos de su cargo: un `deny` dejaría de aplicarse.
