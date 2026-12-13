# ADR 0014 — Permisos por cargo que se hacen cumplir (accessExplicit)

- `Position.accessExplicit?: boolean`, `accessUpdatedAt?`, `accessUpdatedBy?` (opcionales; documentos viejos sin ellos = comportamiento de siempre).
- Con `accessExplicit: true`: trazabilidad y academia en Tracer/Horarios se exigen según `permissions`/`permissionLevels` del cargo
  (ausente = MODULE_DENIED; `view` = READ_ONLY; sin nivel = `edit`). `resolveAllowedModules` no agrega trazabilidad como módulo global.
- Prioridad: admin/root sin cambios > override del usuario para ese módulo > cargo explícito > nada (histórico).
- `KLOCK_ACCESS_ENFORCEMENT=false` lo apaga todo. Caché de 15 s por proceso; editar un cargo la vacía en el proceso que atiende (el otro servidor, ≤ 15 s).
- Validación estricta (400 `{code,message,details}`) solo cuando el cargo es o pasa a ser explícito; clientes viejos siguen con la validación laxa.
- Auditoría: `configAudit` área `positions`, claves `<id> (<nombre>).permissions|permissionLevels|accessExplicit`.
- Sin índices nuevos. Sin variables nuevas. API_LEVEL sigue en 4 (el frontend detecta soporte con `GET /positions/modules-catalog`; 404 = servidor viejo).

## Anexo (ADR 0015): funciones de Tracer por cargo

- `Position.tracerFeatures?: Record<clave, boolean>` (solo `ADMIN_TRACER_KEYS` permitidas por el root). `null`/`{}` en PATCH lo quita.
  Sin el módulo `trazabilidad` en el cargo se ignora (POST) o se limpia (PATCH). Auditoría: `positions`, claves `<id> (<nombre>).tracerFeatures.<clave>`.
- Errores 400 `{code,message,details}`: `INVALID_FEATURE`, `FEATURE_NOT_ALLOWED` (`details.keys`), `ROOT_ONLY_FEATURE`.
- `GET /turnos/api/positions/tracer-features-catalog` y `tracerFeatures` dentro de `modules-catalog`.
- `GET /trazabilidad/api/settings/features`: con sesión verificada con `uid`, rol no admin/root y cargo con `tracerFeatures`,
  cada clave definida vale `allowed && cargo[k]` (`perUser: true`); el resto, el valor de la empresa. `allowed` sigue siendo el de la empresa.
- Servidor: el correo automático al completar y `POST /operations/:code/send-email` respetan `sendEmail=false` del cargo (403 `FEATURE_DISABLED` en el manual).
  El resto de funciones (escáner, marca de agua, etc.) son solo de UI. Caché de 15 s compartida con klock-access; se invalida al editar cargos. Sin índices nuevos.
