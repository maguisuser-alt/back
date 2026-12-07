# ADR 0002: Cola de correo en Mongo (`email_outbox`) con lease por trabajo, procesada por los dos servidores

- **Fecha:** 2026-12-07
- **Estado:** propuesta
- **Plan:** [../2026-12-07-correo-tracer.md](../2026-12-07-correo-tracer.md)

## Contexto

Hoy el correo se envía de dos formas:

- **Síncrono** en `POST /operations/:tc/send-email`. Los reintentos del cliente por timeout (20 s y dos reintentos) y la cola sin conexión producen duplicados.
- **Sin esperar el resultado** (`void`) al completar un registro. Un rechazo no capturado puede terminar el proceso de Node.

No hay registro de envíos, ni reintentos, ni estado visible para el usuario. El backend corre en dos servidores de Render con un Mongo compartido y el front cambia de servidor si uno falla. WhatsApp ya resolvió algo parecido con `whatsapp_send_jobs` (claim atómico y TTL) y un lease por sesión (`session-lease.ts`).

## Decisión

- Una colección `email_outbox` con un trabajo por correo y los estados `queued`, `sending`, `retry`, `sent` y `failed`.
- **Idempotencia al encolar:** índice único `idempotencyKey`.
  - Manual: `hash(companyId|kind|ref|clientRequestId)`.
  - Automático: `hash(companyId|auto-complete|trackingCode|completedAt)`.
  - Endpoint viejo: ventana de 2 minutos.
- **Los dos servidores procesan la cola.** Un trabajo se toma con `findOneAndUpdate` atómico y un lease de 120 s. Un lease vencido se puede reclamar. No hace falta un dueño único como en WhatsApp, porque el proveedor de correo no tiene estado.
- **Backoff:** 1, 5, 15 y 60 min, con variación aleatoria, `Retry-After` y un máximo de 5 intentos. Los errores `config` y `permanent` no se reintentan.
- **Ritmo:** concurrencia 1 y al menos 1 s entre envíos por servidor. El servidor que encola hace un *kick* y además hay un tick cada 15 s. `EMAIL_WORKER=false` apaga el procesador en un servidor.
- **Contenido:** no se guarda el HTML ni los adjuntos. Se generan al enviar (con URL firmadas nuevas). TTL de 90 días.
- El cupo diario por empresa y el global se guardan en `email_quota` con `$inc` condicional.

## Alternativas

- **Envío directo con `await` en la ruta:** es simple, pero mantiene los duplicados y los timeouts móviles, y no permite reintentar ni ver el estado.
- **Reutilizar `whatsapp_send_jobs` y `createJobStore`:** esa cola guarda la respuesta HTTP de una ruta repetida dentro del servidor, tiene TTL de 24 h y su `claim` va por sesión de WhatsApp, no por reintentos con backoff. Sí se copia su patrón de persistencia inyectable para las pruebas.
- **Una cola externa (Redis/BullMQ, SQS):** añade infraestructura y costo para un volumen bajo (cientos de correos al día).
- **Un solo procesador con lease global, como WhatsApp:** no hace falta y crea un punto único de fallo.

## Consecuencias

- La respuesta llega en menos de 500 ms (202) y el envío sobrevive a cortes de red, al cierre de la app y a la caída de un servidor.
- Hay una colección y unos índices nuevos (se crean de forma idempotente al conectar).
- Con SMTP la entrega es al menos una vez.
- El front consulta el estado brevemente, y si el trabajo sigue pendiente lo informa sin bloquear al usuario.
