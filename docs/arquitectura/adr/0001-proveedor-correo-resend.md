# ADR 0001: Proveedor de correo del Tracer: Resend por HTTP detrás de una interfaz y SMTP como alternativa

- **Fecha:** 2026-12-07
- **Estado:** reemplazado por [ADR 0004](0004-correo-gratuito-brevo-servicio-comun.md) (2026-12-07). Resend se mantiene solo como adaptador opcional y como respaldo cuando haya un dominio propio.
- **Plan:** [../2026-12-07-correo-tracer.md](../2026-12-07-correo-tracer.md)

## Contexto

`trazabilidad/lib/email.ts` usa hoy Resend cuando existe `RESEND_API_KEY` y SMTP (nodemailer) en caso contrario. Tiene tres problemas:

- Si falta `RESEND_FROM`, el remitente pasa a ser `onboarding@resend.dev`, que solo entrega al dueño de la cuenta.
- Los errores del proveedor no se clasifican, así que no se puede decidir cuándo reintentar.
- Los dos servidores de Render envían, y Render bloquea el SMTP saliente en los planes gratuitos (el propio código lo anota).

Necesitamos un envío idempotente, porque hay dos servidores y reintentos, y con buena entregabilidad.

## Decisión

- Se define una interfaz `EmailProvider` (`send(msg, signal)`) con dos implementaciones: `ResendProvider` (HTTPS, cabecera `Idempotency-Key` igual a `jobId`, `tags` sin datos personales) y `SmtpProvider` (nodemailer).
- **Resend es el proveedor principal.** SMTP solo se usa si no hay `RESEND_API_KEY`. No se cambia de proveedor automáticamente cuando uno falla, porque dos proveedores con remitentes distintos complican SPF, DKIM y la depuración.
- **No hay remitente por defecto.** Sin `RESEND_FROM` (o `SMTP_FROM`), el envío se considera "no configurado" (503 y `GET /email/status`).
- Los errores se clasifican en `retryable` (429, 5xx, red), `permanent` (422 y otros 4xx, SMTP 5xx) y `config` (401, 403, `EAUTH`).
- El envío sale de un **subdominio dedicado** verificado con DKIM, SPF y DMARC (`p=none` primero y `quarantine` después).

## Alternativas

- **Solo SMTP con una cuenta corporativa:** no tiene idempotencia, queda bloqueado en Render gratuito, los límites diarios son bajos y el remitente queda atado a un buzón.
- **Amazon SES:** es más barato a gran escala, pero exige más configuración (IAM, salir del modo sandbox, gestionar rebotes con SNS) y otra cuenta de nube.
- **SendGrid, Postmark o Brevo:** son equivalentes. Resend ya está integrado en el código y en las variables de producción, así que cambiar no aporta.

## Consecuencias

- La entrega es idempotente con Resend durante 24 h. Con SMTP es al menos una vez.
- Resend es un encargado del tratamiento ubicado en EE. UU., y eso debe constar en la política de datos (Ley 1581).
- Hay un costo y límites del plan (gratuito: unos 100 correos al día). Se protege con cupos por empresa y global.
- Cambiar de proveedor en el futuro solo exige una nueva implementación de `EmailProvider`.
