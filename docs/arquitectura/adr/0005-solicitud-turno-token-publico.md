# ADR 0005: Solicitud de turno como subdocumento `Turn.request`, con enlace público de un solo uso derivado por HMAC

- **Fecha:** 2026-12-12
- **Estado:** propuesta
- **Plan:** [../2026-12-12-turnos-solicitudes-permisos.md](../2026-12-12-turnos-solicitudes-permisos.md)

## Contexto

Hoy se envía una "confirmación de turno" por WhatsApp desde el navegador, en un bucle sin cola (`AttendanceAdminPage.tsx:868-884`). La respuesta por botón se guarda suelta y no toca el turno (`lib/whatsapp-turnos.ts:32-65`). No hay vencimiento, ni recordatorio, ni aviso al supervisor, ni enlace sin login.

`Turn.estado` está sobrecargado: `confirmado` sin `checkIn` significa que el empleado confirmó, y con `checkIn` significa que el supervisor firmó (`turns.ts:324-337`). Además, hay tres frontends en producción que leen ese campo.

Restricciones:

- Dos servidores comparten Mongo y solo el principal abre WhatsApp (`WHATSAPP_ROLE=relay`).
- Render Free se duerme.
- Ley 1581: datos mínimos en lo público.
- Ley 1010: hay que registrar quién respondió, cuándo y por qué vía; el silencio no es aceptación.

## Decisión

1. **La solicitud vive en el subdocumento opcional `Turn.request`**, con su propio estado (`enviada | aceptada | rechazada | vencida | cancelada`), `expiresAt`, `reminderAt`, canales, vía de respuesta, motivo y `events[]` (máximo 30).
   - `Turn.estado` **no cambia de significado**: solo pasa a `confirmado` o `rechazado` cuando la solicitud se acepta o se rechaza, con el mismo efecto que el botón actual del empleado.
   - `vencida` y `cancelada` no tocan el turno.
2. **Un solo módulo (`lib/turn-requests.ts`) modifica la solicitud**, siempre con actualizaciones condicionales sobre `request.id` y `request.status`. `updateTurn` deja de escribir `request`, para evitar escrituras perdidas.
3. **Enlace público `/turno/:token`:**
   - `token = base64url(HMAC-SHA256(K, 'treq:v1:' + requestId + ':' + attempt))`, con `K` derivada de `JWT_SECRET` por HKDF.
   - En Mongo (`turnRequestTokens`) **solo se guarda `sha256(token)`**, con `expiresAt` (TTL de 7 días después de vencer) y `usedAt`.
   - Es de un solo uso (marca atómica), caduca, se revoca al cancelar o reenviar, tiene límite de tasa por IP y devuelve solo el primer nombre, la fecha, la hora, la sede y la empresa.
4. **Envío asíncrono con despacho reintentable** (`jobs/turnRequests.ts`):
   - El POST solo persiste y responde.
   - El correo se despacha en cualquiera de los dos servidores. WhatsApp solo en el principal; el relay lo "despierta" con una llamada interna.
   - Reclamo atómico por canal, backoff de 1, 5 y 15 min, máximo 3 intentos.
   - Vencimiento y aviso al supervisor en los dos servidores (idempotentes), más vencimiento perezoso en las lecturas.
5. **Respuesta por WhatsApp** con botones `treq:<rid>:si|no|ayuda`. Se empareja por id del botón, luego por mensaje citado y luego por única pendiente del número. Ante ambigüedad no se cambia nada. Los JID `@lid` se resuelven con `key.remoteJidAlt`.

## Alternativas

- **Colección aparte `turnRequests`:** permite historial completo y varias solicitudes por turno, pero obliga a cruzar datos en cada listado de turnos y añade otra fuente de verdad. Se descarta por tiempo (1–2 días). `events[]` cubre la auditoría necesaria.
- **Nuevos valores de `Turn.estado`** (`solicitado`, `vencido`): romperían los frontends en producción, que hacen `switch` sobre `estado`, y mezclarían la decisión laboral con el canal.
- **Token aleatorio guardado en claro** (como `UserInvitation`): una fuga de la base daría enlaces válidos.
- **Token aleatorio con hash y envío síncrono:** el despacho asíncrono no podría reconstruir el enlace.
- **Token cifrado en la base:** obliga a manejar otra clave y a limpiar ese campo.
- **JWT como token del enlace:** es largo para WhatsApp y no permite "un uso" sin estado igualmente.
- **Enviar dentro del POST:** 50 turnos con 2 s entre mensajes superan el tiempo de una petición y no funciona en el relay.

## Consecuencias

- Los documentos viejos y los frontends viejos siguen igual. No hay migración.
- Rotar `JWT_SECRET` invalida los enlaces vigentes (aceptable; se documenta).
- Si un supervisor pide el enlace para compartirlo a mano, la evidencia de quién respondió es más débil, y queda marcado (`sharedManually`).
- Los jobs dependen de que algún servidor esté despierto. El vencimiento perezoso cubre la consistencia de lo que se ve, pero no el envío del recordatorio.
- Queda pendiente una cola general de mensajes (O14) y Cloud API.
