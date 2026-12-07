# ADR 0003: Destinatarios de correo en una lista permitida por empresa (`emailRecipients`), compatible con `emailTo`

- **Fecha:** 2026-12-07
- **Estado:** propuesta
- **Plan:** [../2026-12-07-correo-tracer.md](../2026-12-07-correo-tracer.md)

## Contexto

`company_settings.emailTo` es un texto con correos separados por coma. La corrección QA-08 impide enviar a correos que no estén en ese texto, salvo para root. Hoy no se puede:

- Elegir destinatarios al enviar.
- Distinguir quién recibe los envíos automáticos.
- Etiquetar los correos.

Además, `PUT /settings/email` no comprueba el rol. WhatsApp usa `whatsappDestinations` (con id igual al destino) y contactos locales del dispositivo.

## Decisión

- Se añade el campo opcional `emailRecipients: { id (= correo en minúsculas), label, email, auto }[]` y se mantiene `emailTo`, que siempre se reescribe como los correos unidos por coma.
- `readRecipients()` es la única forma de leer destinatarios:
  - Si no hay lista, la deriva de `emailTo`.
  - Si `emailTo` cambió por otra vía (el panel root de turnos o un front viejo), **`emailTo` manda** y se conservan las etiquetas de los correos que coinciden.
- **Solo se envía a la lista** (salvo root). Los destinatarios libres quedan fuera de la iteración 1.
- Solo `admin` o `root` (en sesiones verificadas) pueden editar la lista, con validación de formato y un máximo de 20. Si el valor no cambia, el `PUT` responde 200 sin comprobar el rol, por compatibilidad con la pantalla de Configuración.
- Los envíos automáticos van a los destinatarios con `auto: true` (por defecto `true` en los datos viejos).

## Alternativas

- **Destinatarios libres con cupo:** son más flexibles, pero convierten el remitente en un relay abierto para cualquier operativo y aumentan el riesgo de spam y de fuga de datos.
- **Contactos locales en el dispositivo, como `wa-contacts`:** se pueden saltar la lista permitida y no se comparten entre equipos.
- **Contactos de empresa unificados (teléfono y correo):** tienen sentido más adelante. Hoy exigirían migrar WhatsApp.

## Consecuencias

- No hace falta migración. Los fronts y el panel root viejos siguen funcionando.
- Un operativo no puede desviar informes a un correo externo.
- Enviar a alguien nuevo exige que un admin lo agregue (es una fricción aceptada).
- Los correos se guardan en `company_settings` y en el outbox (con TTL), y se tratan como datos personales (Ley 1581).
