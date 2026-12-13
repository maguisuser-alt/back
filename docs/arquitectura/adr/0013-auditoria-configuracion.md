# ADR 0013: Auditoría mínima de cambios de configuración (`configAudit`)

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§3.4, §4.8)

## Contexto

Hoy no se registra quién cambió los ajustes de empresa, de trazabilidad o, a partir de ahora, la marca. Los permisos por usuario ya tienen `accessAudit` (ADR 0006), con su propio esquema.

## Decisión

1. Se crea la colección `configAudit` con `{ id, companyId, area, actorUserId, actorName, changes: [{ key, before, after }], at }` y el índice `{ companyId: 1, at: -1 }`.
2. Las áreas son `settings`, `branding`, `logo`, `tracer-features` y `root-tracer`. En los cambios del panel root, `actorUserId = 'root'`.
3. Solo se registran las claves que cambiaron, y si nada cambió no se escribe. Sin IP ni user-agent. `emailTo` se enmascara y el logo solo guarda la versión.
4. La auditoría se escribe después de la escritura principal. Si falla, se registra en consola y **no** se falla la operación: el registro es de buen esfuerzo, no transaccional.
5. Se lee con `GET /settings/audit` (admin, ≤ 50) y con `lastChange` en los `GET` de cada área.

## Alternativas

- **Reutilizar `accessAudit`:** tiene otro esquema (`targetUserId`) y otro índice, y mezclarlos complica las consultas.
- **Auditoría transaccional:** requiere transacciones en Mongo. Es excesivo para este nivel de riesgo.
- **TTL:** no hay política de retención definida y el volumen es bajo. Queda pendiente.

## Consecuencias

- El admin ve "Último cambio: X · hace N" y el soporte puede reconstruir el historial.
- En caso de fallo de Mongo puede quedar algún cambio sin registrar. Se acepta.
