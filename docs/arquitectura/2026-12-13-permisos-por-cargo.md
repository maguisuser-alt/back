# ADR 0014 — Permisos por cargo que se hacen cumplir (accessExplicit)

- `Position.accessExplicit?: boolean`, `accessUpdatedAt?`, `accessUpdatedBy?` (opcionales; documentos viejos sin ellos = comportamiento de siempre).
- Con `accessExplicit: true`: trazabilidad y academia en Tracer/Horarios se exigen según `permissions`/`permissionLevels` del cargo
  (ausente = MODULE_DENIED; `view` = READ_ONLY; sin nivel = `edit`). `resolveAllowedModules` no agrega trazabilidad como módulo global.
- Prioridad: admin/root sin cambios > override del usuario para ese módulo > cargo explícito > nada (histórico).
- `KLOCK_ACCESS_ENFORCEMENT=false` lo apaga todo. Caché de 15 s por proceso; editar un cargo la vacía en el proceso que atiende (el otro servidor, ≤ 15 s).
- Validación estricta (400 `{code,message,details}`) solo cuando el cargo es o pasa a ser explícito; clientes viejos siguen con la validación laxa.
- Auditoría: `configAudit` área `positions`, claves `<id> (<nombre>).permissions|permissionLevels|accessExplicit`.
- Sin índices nuevos. Sin variables nuevas. API_LEVEL sigue en 4 (el frontend detecta soporte con `GET /positions/modules-catalog`; 404 = servidor viejo).
