# ADR 0004: Correo 100 % gratuito: Brevo por API HTTP como proveedor principal, detrás de un servicio común `core/email`

- **Fecha:** 2026-12-07
- **Estado:** propuesta. **Reemplaza a** [ADR 0001](0001-proveedor-correo-resend.md).
- **Plan:** [../2026-12-07-correo-gratuito.md](../2026-12-07-correo-gratuito.md)

## Contexto

- El envío de correo debe ser **gratuito de forma permanente**.
- El backend corre en **Render Free** (`render.yaml`, `plan: free`) en dos servidores. Desde septiembre de 2025 Render Free bloquea el SMTP saliente (puertos 25, 465 y 587), así que Gmail SMTP o cualquier SMTP solo sirve en local.
- **No hay dominio propio**: solo `*.vercel.app` y `*.onrender.com`. Comprar uno rompe el "100 % gratis".
- El ADR 0001 eligió Resend. Resend Free da unos 100 correos al día y **exige un dominio verificado** para enviar a terceros. Con `onboarding@resend.dev` solo entrega al dueño de la cuenta.
- El volumen estimado es de 20 a 80 correos al día, con picos de unos 150 (se cuenta por destinatario).
- El código de correo está acoplado al Tracer (`trazabilidad/lib/email.ts`) y tiene un `void` sin `catch` que puede terminar el proceso.

## Decisión

1. **Proveedor principal: Brevo (plan Free, unos 300 al día) por su API HTTP**, con remitente de un buzón verificado (escenario sin dominio) o con un dominio autenticado si llega a existir.
2. **Respaldo opcional**, apagado por defecto y solo ante errores reintentables (5xx, 429, red o cupo agotado):
   - **Mailjet** sin dominio (unos 200 al día).
   - **Resend** con dominio.
   - Nunca se usa el respaldo ante errores de configuración o permanentes.
3. **Un servicio común en `src/core/email/`**:
   - `sendEmail(msg)` **nunca rechaza** y devuelve `SendEmailResult` con errores clasificados (`config`, `permanent`, `retryable`).
   - Adaptadores `brevo`, `resend`, `mailjet` (por `fetch`, sin dependencias nuevas), `smtp` (nodemailer, solo local), `console` y `file` (pruebas).
   - La selección se hace con `EMAIL_PROVIDER`. Si falta, el orden automático mantiene Resend mientras exista `RESEND_API_KEY` (compatibilidad del despliegue).
4. **El remitente sale siempre de la configuración** (`EMAIL_FROM`). No hay valor por defecto en producción.
5. **Plantillas con escape automático** (`html```) y versión de texto obligatoria.
6. **Reintentos cortos en el proceso**:
   - 3 intentos con jitter y respeto de `Retry-After`.
   - No se reintenta un timeout en proveedores sin idempotencia.
   - Dedupe en memoria por `idempotencyKey`.
   - Los reintentos duraderos quedan para la cola del ADR 0002.

## Alternativas

- **Mantener Resend (ADR 0001):** sin dominio no entrega a terceros y su cupo (100 al día) es menor que el pico estimado. Se mantiene como adaptador y como respaldo en el escenario con dominio.
- **Gmail SMTP con nodemailer en producción:** está bloqueado en Render Free. Pasar a un plan de pago de Render no es gratis.
- **Mailjet como principal:** tiene menos cupo (200 al día) y añade su marca en el plan Free. Queda como respaldo.
- **SMTP2GO, MailerSend o Postmark:** tienen cuotas bajas o exigen dominio.
- **SendGrid:** ya no tiene plan gratuito permanente.
- **Amazon SES:** no es gratis de forma permanente y exige más configuración (sandbox, IAM).
- **Puerto 2525 para usar SMTP en Render Free:** depende de una omisión de la plataforma. Se descarta.

## Consecuencias

- Costo cero con unos 300 correos al día, o unos 500 con el respaldo.
- Sin dominio, la entregabilidad es limitada: el remitente de Gmail no queda alineado con DMARC y los correos pueden ir a spam, sobre todo en Outlook. Mejorarla solo exige autenticar un dominio, cambiando variables y no código.
- Brevo no tiene idempotencia nativa. La entrega es "como mucho una vez por proceso y clave" y "al menos una vez" entre los dos servidores. El ADR 0002 (outbox) debe asumirlo.
- Hay que desactivar en Brevo el bloqueo por IP autorizadas, porque Render no tiene IP fija.
- Brevo y Mailjet (UE) son encargados del tratamiento: hay que declararlos en la política de datos (Ley 1581).
- Turnos y academia pueden usar el mismo servicio sin tocar los adaptadores.
- Las cifras de los planes gratuitos se deben volver a confirmar en las URL oficiales: no se pudieron abrir en la sesión de diseño.
