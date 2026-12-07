# Envío de mensajes por correo desde el Tracer

- **Fecha:** 2026-12-07
- **Autor:** arquitectura (Ommex/Klock)
- **Repos:** `back/backend` (dominio `src/domains/trazabilidad`) y `micro-ommex_traser`, rama `claude/project-structure-improvement-c2ufpz` en los dos.
- **ADR relacionados:**
  - [0001: proveedor de correo](adr/0001-proveedor-correo-resend.md)
  - [0002: cola de correo en Mongo](adr/0002-cola-correo-outbox-mongo.md)
  - [0003: destinatarios en lista permitida](adr/0003-destinatarios-lista-permitida.md)
- **Estado:** propuesta para revisión. Este documento no cambia código.
- **Actualización (2026-12-07):** el proveedor y el servicio de correo se rediseñaron con la restricción "100 % gratis" en [2026-12-07-correo-gratuito.md](2026-12-07-correo-gratuito.md) y el [ADR 0004](adr/0004-correo-gratuito-brevo-servicio-comun.md), que reemplaza al 0001. Las §4 y §4.1 de este documento quedan sustituidas. El outbox, la lista permitida y la UI siguen vigentes para una iteración posterior.

---

## 0. Resumen

El Tracer **ya envía correos**: un informe de un registro (operación o recepción), de forma automática al completarlo o de forma manual con el botón "Compartir → Correo". Usa Resend por HTTP y, si no hay `RESEND_API_KEY`, SMTP con nodemailer. El envío actual es **síncrono y no tiene registro, cola, idempotencia ni reintentos**. Además tiene un fallo que puede **tumbar el proceso** del servidor (ver B1).

La propuesta **no crea un sistema nuevo desde cero**. Convierte el envío actual en un envío confiable y visible:

1. Una **cola en Mongo** (`email_outbox`) que procesan los dos servidores de Render. Cada trabajo tiene un lease, idempotencia por `clientRequestId` y por `Idempotency-Key` de Resend, y reintentos con backoff.
2. Una **lista de destinatarios con nombre** por empresa (`emailRecipients`), compatible con el `emailTo` actual. Por seguridad solo se envía a destinatarios de esa lista (se mantiene la regla QA-08).
3. En la UI, el mismo patrón que WhatsApp: un selector de destinatarios en el modal "Enviar registro", avisos flotantes con estado (enviado, pendiente, falló y reintentar), historial de correos del registro y un botón "Enviar prueba" en Configuración.

**Primera iteración (1 a 2 días):** informe de registro (manual y automático) sobre la cola, corrección de los fallos B1 a B9, destinatarios con nombre, envío de prueba y estado del envío. **Queda para después:** Excel de tablas, códigos no encontrados, aviso de conteo cerrado, vista previa HTML, webhooks de entrega y destinatarios libres.

---

## 1. Estado actual verificado en el código

### 1.1 Qué existe hoy

| Pieza | Dónde | Qué hace |
|---|---|---|
| Construcción y envío | `back/backend/src/domains/trazabilidad/lib/email.ts` (191 líneas) | Arma el HTML del registro con `buildOperationHtml`: datos, ruta, fotos como `<img src=driveUrl>`, productos con fotos y enlaces a audios y documentos. Descarga audios y documentos con `safeFetch` y los adjunta en base64 (hasta 25 MB cada uno, sin tope total). Si hay `RESEND_API_KEY` envía con Resend (`fetch` a `api.resend.com/emails`). Si no, usa SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`). Si no hay ninguno, devuelve `false`. **SMTP no actúa como respaldo cuando Resend falla:** solo se usa si no hay clave de Resend. |
| Remitente | `email.ts`, `sendWithResend` | `RESEND_FROM ?? SMTP_FROM ?? 'Klock <onboarding@resend.dev>'`. |
| Envío automático | `routes/operations.ts`, `PATCH /api/operations/:trackingCode/complete` (líneas 1473 a 1540) | Si `company_settings.sendEmail === true` y existe `emailTo`, llama `void sendOperationEmail(...)` sin esperar ni capturar el error. |
| Envío manual | `routes/operations.ts`, `POST /api/operations/:trackingCode/send-email` (líneas 2111 a 2170) | Es síncrono: descarga los adjuntos y envía dentro de la misma petición. Si llega un `to` en el body, todas sus direcciones deben estar en `emailTo` (o el usuario debe ser root): es la regla QA-08 (`recipientsAllowed`). Responde `200 { message, to }`. Si no hay proveedor responde 503 con un mensaje que solo menciona SMTP. Si falla, responde 500 con el texto del error del proveedor. Registra `correo_enviado` en `activity_log`. |
| Ajustes | `routes/settings.ts`: `GET` y `PUT /api/settings/email` (líneas 578 a 611); `PUT /features` (bandera `sendEmail`) | `emailTo` es un texto con correos separados por coma. El `PUT` **no comprueba el rol ni valida el formato**. El root también fija `emailTo` desde el panel de turnos (`turnos/routes/root.ts:281-329`, que llama `applyRootFeatures`). |
| Bandera | `lib/features.ts` | `sendEmail` está apagada por defecto (el root debe permitirla). Solo controla el envío **automático**. El envío manual **no** la revisa. |
| Front: envío | `micro-ommex_traser/src/lib/operation-share.ts` (`sendOperationEmailInBackground`) | Hace `POST /operations/:tc/send-email` sin body dentro de `runSendInBackground` (aviso flotante). Siempre envía a `emailTo`. |
| Front: UI | `pages/OperationDetailPage.tsx` (`ShareButton`, ~l. 440 a 620) y `pages/WizardPage.tsx:2531` (`handleShareEmail`) | Opción "Correo electrónico" en el modal. Envía directamente a `emailTo` y no permite elegir destinatarios. |
| Front: ajustes | `pages/SettingsPage.tsx:333`, `:521-536` | Interruptor "Enviar por correo" y un campo de texto con los correos. Hace `PUT /settings/email` **en cada guardado** si `sendEmail` está activo. |

### 1.2 Fallos encontrados (se corrigen en la iteración 1)

| Id | Severidad | Fallo | Evidencia |
|---|---|---|---|
| **B1** | **Alta** | El envío automático puede **tumbar el proceso**. En `complete` se llama `void sendOperationEmail(...)`. Si Resend responde con un código distinto de 2xx, `sendWithResend` lanza una excepción, y lo mismo pasa si falla SMTP. Esa promesa rechazada no la captura nadie: el `try/catch` que la rodea es síncrono y no existe ningún `process.on('unhandledRejection')` en `src/`. En Node 15 o superior, un rechazo no capturado **termina el proceso**. Basta un remitente sin verificar (`onboarding@resend.dev` solo entrega al dueño de la cuenta), una clave vencida o un 429 para que el servidor se reinicie al completar un registro. | `operations.ts:1528`, `email.ts:139-142` y `grep unhandledRejection` sin resultados |
| **B2** | Alta | **Correos duplicados por los reintentos del cliente.** `apiRequest` tiene un timeout de 20 s y reintenta dos veces más ante un timeout o un error de red (`RETRY_DELAYS_MS`). Si al final falla, encola la petición en `sync-queue`, porque `/operations/.../send-email` **no** está en `NO_QUEUE_PATTERNS`. El endpoint descarga los adjuntos dentro de la petición, así que con varios audios o documentos supera fácilmente los 20 s. Resultado: hasta tres envíos inmediatos y otro más al reconectar. El conmutador de respaldo (`backend-failover`) también puede mandar el reintento al otro servidor. | `micro-ommex_traser/src/lib/api.ts:26-58`, `:207-217` |
| **B3** | Media | **Inyección de HTML en el correo.** `comment`, `stepName`, `productCode`, `descripcion`, `fileName`, `operationType`, `operatorName` y `vehiclePlate` se insertan sin escapar. Solo `routeItems` pasa por `esc`. Cualquier operador puede meter enlaces o HTML en un correo que sale con el remitente de la empresa. | `email.ts:61-100` |
| **B4** | Media | **Las imágenes del correo pueden caducar o estar ya caducadas.** Se usa el `driveUrl` guardado sin `refreshPhotoUrls`. Sin `R2_PUBLIC_BASE_URL` son URL firmadas de 7 días (`R2_SIGNED_URL_TTL`), así que un reenvío de un registro de hace 8 días sale con las imágenes rotas, y en la bandeja de entrada se rompen a los 7 días. | `lib/storage.ts:1-18`, `:165` |
| **B5** | Baja | Si no hay proveedor, el 503 dice "Define SMTP_HOST..." aunque el proveedor principal es Resend. | `operations.ts:2162` |
| **B6** | Baja | El 500 devuelve al cliente el texto del error de Resend (hasta 300 caracteres), con datos internos de la configuración. | `operations.ts:2168`, `email.ts:141` |
| **B7** | Media | Si falta `RESEND_FROM`, el remitente pasa a ser `onboarding@resend.dev`, que solo entrega al dueño de la cuenta de Resend. Los clientes no reciben nada y, por B1, el servidor puede caer. | `email.ts:127` |
| **B8** | Media | `PUT /settings/email` no comprueba el rol (un operativo puede cambiar el destinatario y luego "enviar" registros a su propio correo) ni valida el formato. | `settings.ts:597` |
| **B9** | Media | El envío automático se dispara en **cada** `PATCH /complete`, aunque el registro ya estuviera `COMPLETADO`. `complete` se encola sin conexión y se puede reenviar, lo que produce correos duplicados. Además `complete` no llama `sessionCanAccess` (lo hacen otros handlers), así que una sesión verificada de otra empresa podría completar registros ajenos si conoce el código. Esto último no es de correo, pero conviene corregirlo en el mismo cambio porque toca el mismo bloque. | `operations.ts:1473-1484` |
| B10 | Baja | Los adjuntos no tienen tope total. Resend acepta hasta unos 40 MB por correo después de codificar en base64, así que varios audios de 20 MB hacen fallar el envío completo. | `email.ts:118-137` |

### 1.3 Correcciones al punto de partida de la petición

- `chat-queue.ts` **no** está en `src/whatsapp/`. Está en `src/domains/trazabilidad/lib/chat-queue.ts`, y es una cola **en memoria** por chat que solo sirve para no mezclar envíos al mismo chat. Lo que da persistencia y permite el traspaso entre servidores es `lib/send-jobs.ts`, con la colección `whatsapp_send_jobs` (TTL de 24 h y `claim` atómico). En `src/whatsapp/` están `session-lease.ts` (lease por sesión de Baileys) y `relay.ts`.
- `APP_PUBLIC_URL` es la URL de **Klock (turnos)**: la usa `turnos/routes/whatsapp-turnos.ts:36` para enlazar a `/dashboard/asignacion-turnos`. **No sirve** para enlaces al Tracer. Hace falta una variable nueva, `TRACER_PUBLIC_URL`.
- Los destinos de WhatsApp tienen dos fuentes:
  - Una lista en el servidor (`company_settings.whatsappDestinations`, con id igual al número).
  - Contactos **guardados en el dispositivo** (`wa-contacts.ts`, en `localStorage`, hasta 30).

  Las "plantillas" (`lib/text-templates.ts`) también son locales del dispositivo. No hay plantillas de mensaje en el servidor que se puedan compartir con el correo.
- El envío manual por correo **no** depende de la bandera `sendEmail`: basta con que haya `emailTo`. `sendEmail` solo controla el envío automático. Se mantiene así para no romper nada (ver decisión D4).
- El enlace público firmado (`/share/:trackingCode?s=`) **no caduca** (es un HMAC del código) y la página pública **oculta las fotos** (`toPublicShare`). Sirve como "Ver registro" en el correo, pero no sustituye a las fotos.

---

## 2. Casos de uso y alcance

| # | Caso | Disparo | Contenido | Iteración |
|---|---|---|---|---|
| U1 | **Informe de un registro** (operación entrante o saliente, recepción, actividad) | Manual (Compartir → Correo) | Resumen (tipo, placa, operador, ruta, horas, totales), fotos generales y por producto, observaciones, adjuntos de audio y documento, enlace "Ver registro" y una nota opcional del remitente | **1** |
| U2 | Informe al **completar** un registro | Automático (`sendEmail` activo), solo a destinatarios con `auto: true` | Igual que U1, sin nota | **1** |
| U3 | **Correo de prueba** | Manual, solo admin o root (Configuración) | Texto corto con la empresa, el remitente y la fecha. Comprueba el dominio y que llegue | **1** |
| U4 | **Códigos no encontrados** (`NotFoundCodesPanel`) | Manual | Tabla de códigos con fecha y lugar, y un CSV adjunto | 2 |
| U5 | **Tabla en Excel** (`SheetsModal` y `xlsx-styled.ts`) | Manual | Un `.xlsx` generado en el navegador (≤ 8 MB) y un resumen | 2 |
| U6 | **Conteo cerrado** (`received/count-sessions`, acción `close`) | Automático (bandera nueva) | Resumen recibido frente a esperado, diferencias y Excel adjunto | 3 |
| U7 | Resumen diario de registros completados | Automático (programado) | Lista del día | Fuera (evaluar) |

Criterio para elegir: U1 y U2 ya existen y son los que se usan, así que hacerlos confiables tiene el mayor valor y el menor riesgo. U4 y U5 necesitan subir archivos y un contrato nuevo. U6 necesita definir el contenido con el negocio.

**Iteración 1 (1 a 2 días, dos carriles en paralelo):** U1, U2, U3 y la corrección de B1 a B9. **Fuera de la iteración 1:**

- U4 a U7.
- Vista previa HTML del correo (la iteración 1 muestra un resumen: asunto, destinatarios y número de fotos y adjuntos).
- Webhooks de entrega o rebote de Resend.
- Destinatarios libres escritos en el momento.
- Plantillas de asunto o cuerpo por empresa.
- PDF generado en el servidor.
- Recibir correos o responder desde la app.
- Seguimiento de aperturas.

---

## 3. Arquitectura objetivo

### 3.1 Módulos

```
back/backend/src/domains/trazabilidad/
  lib/email.ts                  ← fachada de compatibilidad (re-exporta sendOperationEmail → enqueue+process)
  lib/email/
    provider.ts                 ← interfaz EmailProvider; ResendProvider (fetch + Idempotency-Key); SmtpProvider (nodemailer);
                                   selectProvider(); classifyError() → retryable | permanent | config
    render-operation.ts         ← buildOperationHtml/text MOVIDO desde email.ts, con escape total (B3); puro y probado
    recipients.ts               ← normalizeEmail, isValidEmail, readRecipients(doc) (compat emailTo), reconcile, allow-list
    attachments.ts              ← collectAttachments con tope total (B10) y degradación a enlace
    outbox.ts                   ← createOutbox(persistence, now): enqueue (idempotente), claim (lease), markSent, markFailed (backoff)
    worker.ts                   ← bucle por servidor: tick + kick; concurrencia 1; espaciado; procesa un trabajo
    quota.ts                    ← cupo diario por empresa en Mongo
  routes/email.ts               ← NUEVO router /api/email (protegido)
  routes/operations.ts          ← SOLO 2 cambios: complete → enqueueAuto; send-email → outbox (compat)
  routes/settings.ts            ← GET/PUT /settings/email ampliados (emailRecipients) + rol
  index.ts                      ← monta /api/email; arranca startEmailWorker() tras conectar Mongo

micro-ommex_traser/src/
  lib/email-send.ts             ← NUEVO (lógica pura, probada): crear trabajo, consultar estado, compatibilidad con backend viejo
  lib/email-api.ts              ← NUEVO: wrappers tipados de /email/* y sondeo de capacidad (GET /email/status)
  lib/operation-share.ts        ← sendOperationEmailInBackground usa email-send.ts
  components/EmailRecipientsPicker.tsx   ← NUEVO: lista con casillas + nota (paso "email" del modal)
  components/EmailSettingsSection.tsx    ← NUEVO: sacado de SettingsPage (lista, auto, probar, estado)
  components/EmailHistory.tsx            ← NUEVO: "Correos de este registro" en el detalle
  pages/OperationDetailPage.tsx ← ShareButton: paso 'email' (como el paso 'whatsapp')
  pages/WizardPage.tsx          ← handleShareEmail abre el mismo selector
  pages/SettingsPage.tsx        ← reemplaza el bloque de correo por <EmailSettingsSection/>
```

No se parte `operations.ts` (2.200 líneas o más). Solo se cambian los dos handlers que envían correo, y la lógica nueva vive en `lib/email/` y `routes/email.ts`. Así se cumple en parte la recomendación de `reportes/01-arquitectura.md` (sacar `email` de `operations.ts`) sin una reescritura.

### 3.2 Flujo

```mermaid
flowchart LR
  subgraph Front[Tracer PWA]
    A[Compartir → Correo] --> P[EmailRecipientsPicker]
    P -->|POST /email/operations/:tc + clientRequestId| API
    T[Aviso flotante] -->|GET /email/jobs/:id cada 2-5 s| API
    H[EmailHistory] -->|GET /email/jobs?trackingCode| API
  end
  subgraph Render1[Servidor principal]
    API[routes/email.ts] -->|enqueue idempotente + cupo| OB[(email_outbox)]
    W1[worker] -->|claim con lease| OB
  end
  subgraph Render2[Servidor respaldo relay]
    API2[routes/email.ts] --> OB
    W2[worker] -->|claim con lease| OB
  end
  C[PATCH /operations/:tc/complete] -->|solo si pasa a COMPLETADO| OB
  W1 & W2 --> R[render-operation + attachments] --> PR{provider}
  PR -->|HTTPS 443 + Idempotency-Key=jobId| RS[Resend]
  PR -.->|solo si no hay Resend| SM[SMTP]
```

### 3.3 Responsabilidades por rol

| Rol (sesión) | Puede |
|---|---|
| `operativo` | Enviar U1 a destinatarios de la lista, ver el estado de los correos de su empresa y reintentar los suyos que fallaron |
| `supervisor` | Lo mismo que `operativo` y reintentar cualquier correo fallido de la empresa |
| `admin` | Lo mismo que `supervisor`, editar destinatarios (`PUT /settings/email`), enviar prueba (U3) y ver el detalle del proveedor en `/email/status` |
| `root` (JWT root real) | Todo, para cualquier empresa. También puede fijar `emailTo` desde el panel de turnos |
| Sesión legacy (`/auth/session`, `verified=false`) | Igual que hoy (el rol lo declara el cliente). Ver el riesgo R7 |

---

## 4. Proveedor y configuración

Decisión: **Resend como proveedor principal y SMTP solo como alternativa configurable**, detrás de una interfaz `EmailProvider`. Detalle en [ADR 0001](adr/0001-proveedor-correo-resend.md).

| Criterio | Resend (API HTTP) | SMTP (nodemailer: Gmail, Workspace, Office 365, Brevo, etc.) |
|---|---|---|
| Funciona en Render | Sí (HTTPS, puerto 443) | Render bloquea el SMTP saliente en planes gratuitos; el propio código lo anota en `email.ts`. Hay que confirmarlo en el plan contratado |
| Idempotencia | Cabecera `Idempotency-Key` (24 h): un reintento no duplica | No existe: se envía al menos una vez |
| Costo y límites (verificar en el panel al contratar) | Gratis: alrededor de 3.000 correos al mes y 100 al día, 1 dominio. Pro: alrededor de 20 USD al mes por 50.000 correos sin tope diario. Límite de unas pocas peticiones por segundo por equipo (2 por defecto). Hasta unos 40 MB por correo con adjuntos | Gmail: unos 500 al día. Workspace: unos 2.000 al día. El remitente debe ser la cuenta autenticada. Contraseña de aplicación |
| Entregabilidad | Dominio propio verificado con SPF, DKIM y DMARC, y reputación gestionada | Buena si es la cuenta corporativa del cliente. Mala con cuentas personales |
| Errores | Códigos HTTP claros (401, 403, 422, 429 con `Retry-After`, 5xx) | Códigos SMTP más difíciles de clasificar |
| Datos | Encargado en EE. UU. (transferencia internacional, ver §9) | Depende del servidor |

### 4.1 Interfaz

```ts
// lib/email/provider.ts
export interface OutgoingEmail {
  from: string                 // de RESEND_FROM / SMTP_FROM (nunca del cliente)
  to: string[]                 // 1..10, ya validados y en la lista permitida
  replyTo?: string
  subject: string              // ≤ 200 caracteres, sin saltos de línea
  html: string
  text: string
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>
  idempotencyKey: string       // = jobId
  tags?: Record<string, string> // companyId, kind (Resend tags; sin datos personales)
}
export type ProviderErrorClass = 'retryable' | 'permanent' | 'config'
export interface EmailProvider {
  readonly name: 'resend' | 'smtp'
  send(msg: OutgoingEmail, signal: AbortSignal): Promise<{ providerMessageId?: string }>
}
export class ProviderError extends Error { constructor(msg: string, readonly cls: ProviderErrorClass, readonly retryAfterMs?: number, readonly httpStatus?: number) { super(msg) } }
export function selectProvider(env = process.env): EmailProvider | null  // Resend si RESEND_API_KEY; si no SMTP completo; si no null
```

Cómo se clasifican los errores:

- **Resend:** 429 y 5xx son `retryable` (si llega `Retry-After`, se respeta). 401 y 403 son `config` (clave o dominio). 422 y los demás 4xx son `permanent`. Un error de red o un timeout es `retryable`.
- **SMTP:** los códigos 4xx de SMTP y los errores de conexión son `retryable`. Los 5xx (por ejemplo 550, buzón inexistente) son `permanent`. `EAUTH` es `config`.

**No hay remitente por defecto `onboarding@resend.dev` (B7).** Si falta `RESEND_FROM` (y `SMTP_FROM`), `selectProvider` devuelve `null` y `/email/status` informa `configured: false, reason: 'FROM_MISSING'`.

### 4.2 Variables de entorno (las mismas en los dos servicios de Render; aquí solo van los nombres)

| Variable | Obligatoria | Uso |
|---|---|---|
| `RESEND_API_KEY` | Sí (con Resend) | Clave con permiso **solo de envío**, restringida al dominio de envío |
| `RESEND_FROM` | Sí | `Ommex Tracer <tracer@<subdominio-de-envío>>` en un dominio verificado |
| `EMAIL_REPLY_TO` | No | Responder a (por ejemplo, el soporte). En la iteración 2 se puede usar el correo del usuario que envía |
| `TRACER_PUBLIC_URL` | No | Base del Tracer en Vercel para el enlace "Ver registro". Si falta, el correo no lleva enlace |
| `EMAIL_DAILY_LIMIT_PER_COMPANY` | No (por defecto 100) | Cupo de destinatarios por empresa y día (hora de Bogotá) |
| `EMAIL_DAILY_LIMIT_GLOBAL` | No (por defecto 90 en el plan gratuito; subirlo con Pro) | Protege el plan del proveedor |
| `EMAIL_WORKER` | No (por defecto `true`) | `false` apaga el procesador en ese servidor (por ejemplo, si el de respaldo no debe enviar) |
| `EMAIL_LOG_TTL_DAYS` | No (por defecto 90) | Cuánto se guarda el registro de envíos |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Solo si no hay Resend | Alternativa |

### 4.3 DNS (lo configura quien administra el dominio)

1. Elegir un **subdominio de envío**, por ejemplo `notificaciones.<dominio>`, para no afectar la reputación ni el SPF del correo corporativo del dominio raíz.
2. Agregar en Resend el dominio. Resend da los registros:
   - **DKIM:** un TXT `resend._domainkey.<subdominio>`.
   - **SPF:** MX y TXT `v=spf1 include:... ~all` en el subdominio de rebote (`send.<subdominio>`).
3. **DMARC:** TXT `_dmarc.<dominio>` (o del subdominio) con `p=none` y un `rua` para recibir informes durante 2 a 4 semanas. Después, `p=quarantine`.
4. Opcional: elegir la región del dominio en Resend (por ejemplo, São Paulo, si está disponible) por latencia.
5. Esperar el estado *Verified* (de minutos a 48 h) **antes** de activar el frontend nuevo. Mientras tanto `/email/status` devuelve `configured: false` y la UI lo muestra.

---

## 5. Contratos de API

Base: `/trazabilidad/api` (el front la llama como `/email/...` con `apiRequest`). Todas las rutas son **protegidas** (`requireToken` y `enforceSessionTenant`) y usan `jsonDefault`. `companyId` sale de la sesión en las sesiones verificadas, y del registro (`op.companyId`) cuando aplica.

### 5.1 Tipos compartidos

```ts
export type EmailKind = 'operation' | 'test'            // iter 2: 'not-found-codes' | 'sheet-xlsx'; iter 3: 'count-closed'
export type EmailTrigger = 'manual' | 'auto'
export type EmailJobState = 'queued' | 'sending' | 'retry' | 'sent' | 'failed'

export interface EmailRecipient { id: string; label: string; email: string; auto: boolean } // id = email en minúsculas

export interface EmailJobView {
  id: string
  kind: EmailKind
  trigger: EmailTrigger
  state: EmailJobState
  trackingCode?: string
  to: string[]
  subject: string
  attempts: number
  maxAttempts: number
  nextAttemptAt?: string     // ISO, si state === 'retry'
  sentAt?: string
  error?: { code: EmailErrorCode; message: string } // mensaje para el usuario, nunca el texto crudo del proveedor
  requestedBy?: string       // nombre visible
  createdAt: string
}

export type EmailErrorCode =
  | 'EMAIL_NOT_CONFIGURED' | 'NO_RECIPIENTS' | 'RECIPIENT_NOT_ALLOWED' | 'INVALID_EMAIL'
  | 'TOO_MANY_RECIPIENTS' | 'EMAIL_QUOTA_EXCEEDED' | 'OPERATION_NOT_FOUND' | 'JOB_NOT_FOUND'
  | 'JOB_NOT_RETRYABLE' | 'ROLE_REQUIRED' | 'TENANT_MISMATCH' | 'VALIDATION'
  | 'PROVIDER_REJECTED' | 'PROVIDER_CONFIG' | 'PROVIDER_UNAVAILABLE'
```

Todos los errores responden `{ message: string; code: EmailErrorCode }`, con mensajes en español listos para mostrar.

### 5.2 `GET /api/email/status`

Sirve para saber si el envío está disponible (el front también lo usa para detectar un backend viejo: un 404 sin `code` significa modo compatibilidad).

- **Permisos:** cualquier sesión. El campo `detail` solo se envía a admin y root.
- **Respuesta 200:**

```ts
{ configured: boolean; provider: 'resend' | 'smtp' | null; reason?: 'NO_PROVIDER' | 'FROM_MISSING';
  features: { recipients: true; jobs: true; test: true };  // capacidades de este backend
  detail?: { fromDomain: string; dailyLimit: number; usedToday: number } }
```

```json
{ "configured": true, "provider": "resend", "features": { "recipients": true, "jobs": true, "test": true },
  "detail": { "fromDomain": "notificaciones.ejemplo.com", "dailyLimit": 100, "usedToday": 12 } }
```

### 5.3 `GET /api/email/recipients`

- **Permisos:** sesión de la empresa (root con `?companyId=`).
- **Respuesta 200:** `{ recipients: EmailRecipient[]; autoOnComplete: boolean }`, donde `autoOnComplete` es el valor efectivo de `sendEmail`.

### 5.4 `GET` y `PUT /api/settings/email` (ampliados y compatibles)

- **GET.** Respuesta: `{ emailTo: string; recipients: EmailRecipient[]; replyTo?: string }`. `emailTo` se mantiene para el front viejo.
- **PUT.** Acepta dos formas de body:
  - Nueva: `{ companyId, recipients: Array<{ label?: string; email: string; auto?: boolean }> }`.
  - Vieja: `{ companyId, emailTo }`.
- **Permisos del PUT:** `admin` o `root` si la sesión es verificada. Si el valor no cambia, responde 200 **sin comprobar el rol**. Esto evita que se rompa el "Guardar" de Configuración cuando lo usa otro rol, porque `SettingsPage` siempre hace este PUT.
- **Validación:** máximo 20 destinatarios. Cada correo se valida con `isValidEmail` (RFC simplificado: `local@dominio.tld`, ≤ 254 caracteres, sin espacios ni comas). Se normaliza a minúsculas y se eliminan los duplicados.
- **Persistencia:** escribe `emailRecipients` y también `emailTo` (los correos unidos por coma).
- **Errores:**
  - 400 `INVALID_EMAIL`: `"El correo «x» no es válido."`
  - 400 `TOO_MANY_RECIPIENTS`
  - 403 `ROLE_REQUIRED`: `"Solo un administrador puede cambiar los destinatarios de correo."`

### 5.5 `POST /api/email/operations/:trackingCode` (U1)

- **Permisos:** sesión de la empresa del registro (`sessionCanAccess`). Root puede enviar para cualquier empresa.
- **Request:**

```ts
{ clientRequestId: string            // UUID v4 generado al tocar "Enviar"; obligatorio (8..64 [A-Za-z0-9-])
  recipientIds?: string[]            // ids de la lista; si se omite → todos los destinatarios
  to?: string[]                      // compat/root: correos; deben estar en la lista (salvo root)
  note?: string                      // ≤ 500 caracteres, texto plano (se escapa)
  includeAttachments?: boolean }     // por defecto true (audios/documentos)
```

```json
{ "clientRequestId": "6f1c2b1e-4c1a-4a8e-9b1a-2a3f8c0d9e11", "recipientIds": ["compras@cliente.com"], "note": "Faltó una caja, ver foto 3." }
```

- **Respuesta 202** (encolado) o **200** (deduplicado: `deduped: true` devuelve el trabajo existente):

```json
{ "deduped": false, "job": { "id": "a1b2c3d4e5f6a7b8c9d0e1f2", "kind": "operation", "trigger": "manual", "state": "queued",
  "trackingCode": "OP-20261207-014", "to": ["compras@cliente.com"], "subject": "Registro OP-20261207-014 — Operación Entrante · ABC123",
  "attempts": 0, "maxAttempts": 5, "requestedBy": "Ana Pérez", "createdAt": "2026-12-07T15:02:11.000Z" } }
```

- **Errores:**

| Código HTTP | `code` | Mensaje |
|---|---|---|
| 400 | `VALIDATION` | "Falta el identificador de la solicitud." / "La nota supera 500 caracteres." |
| 400 | `NO_RECIPIENTS` | "No hay destinatarios de correo. Un administrador puede añadirlos en Configuración → Correo." |
| 400 | `RECIPIENT_NOT_ALLOWED` | "Destinatario no permitido: usa los correos configurados de la empresa." |
| 400 | `TOO_MANY_RECIPIENTS` | "Máximo 10 destinatarios por envío." |
| 404 | `OPERATION_NOT_FOUND` | "Registro no encontrado." (también para registros de otra empresa) |
| 429 | `EMAIL_QUOTA_EXCEEDED` | "Se alcanzó el límite diario de correos de tu empresa (N). Inténtalo mañana." |
| 503 | `EMAIL_NOT_CONFIGURED` | "El envío por correo no está configurado en el servidor. Avisa al administrador." |

- **Idempotencia:**
  - La clave es `sha256(companyId | 'operation' | trackingCode | clientRequestId)`, con índice único. Un reintento del cliente, el respaldo al otro servidor o la cola sin conexión **devuelven el mismo trabajo**.
  - Hay además una protección de doble toque: si existe un trabajo `manual` del mismo registro, con los mismos destinatarios y la misma nota, en estado distinto de `failed` y creado hace menos de 2 minutos, se devuelve ese trabajo (`deduped: true`).
- **Reintentos del cliente:** con el mismo `clientRequestId` son seguros. Esta ruta **sí** se encola sin conexión.

### 5.6 `GET /api/email/jobs/:id` y `GET /api/email/jobs?trackingCode=...&limit=5`

- **Permisos:** sesión de la misma empresa del trabajo. Si no lo es, 404 `JOB_NOT_FOUND`.
- **Respuesta:** `{ job: EmailJobView }` o `{ jobs: EmailJobView[] }`, ordenados por `createdAt` descendente, con `limit` ≤ 20.
- **Rendimiento:** usa el índice `{ companyId, trackingCode, createdAt }`. No recorre la colección completa.

### 5.7 `POST /api/email/jobs/:id/retry`

- **Permisos:** quien lo pidió, o `supervisor`, `admin` o `root` de la empresa.
- **Body:** ninguno. Solo se puede reintentar un trabajo en estado `failed`: pasa a `queued` con `attempts = 0`, conserva el mismo `id` y el mismo `Idempotency-Key`, y cuenta de nuevo en el cupo.
- **Respuestas:** 200 `{ job }`. 409 `JOB_NOT_RETRYABLE`: "Este correo ya se envió o está en curso." 404 `JOB_NOT_FOUND`.

### 5.8 `POST /api/email/test` (U3)

- **Permisos:** `admin` o `root`.
- **Body:** `{ clientRequestId: string; recipientId: string }` (debe ser de la lista).
- **Respuesta:** 202 `{ job }`. El front consulta el estado igual que en U1.
- **Errores:** los mismos de §5.5, más 403 `ROLE_REQUIRED`.
- **Cupo:** máximo 5 pruebas por empresa y hora, para no gastar el cupo.

### 5.8.1 Límites de tamaño

- Body JSON ≤ 100 KB (`jsonDefault`).
- Adjuntos de U1 (los descarga el servidor; el cliente no los sube):
  - Hasta 10 MB por archivo.
  - Hasta 25 MB en total, lo que queda por debajo de unos 40 MB del proveedor después de base64.
  - Lo que supere esos límites se pone como **enlace** en el bloque "Adjuntos" con la nota "(archivo grande: descárgalo desde el enlace)". El enlace usa una URL firmada nueva de R2.
- Imágenes en el cuerpo: máximo 40 `<img>`. Si hay más, se muestra "y N fotos más: ver registro" con el enlace.
- En la iteración 2 (U5), el `.xlsx` se sube en base64 a `POST /api/email/sheets/:sheetId/export` (con `jsonUpload`, decodificado ≤ 8 MB, se comprueba la firma ZIP `PK\x03\x04`). Se guarda en R2 con la clave `email-attachments/{companyId}/{jobId}.xlsx` y una regla de ciclo de vida de 7 días. **Nunca se guarda en Mongo.**

### 5.9 Endpoint viejo (compatibilidad): `POST /api/operations/:trackingCode/send-email`

Se mantiene por si hay un front sin actualizar en caché de la PWA. Por dentro pasa a ser `enqueue` y luego `processNow(jobId)`, con hasta 15 s de espera:

- Clave de idempotencia: la cabecera `Idempotency-Key` si llega. Si no, `legacy:{trackingCode}:{destinatarios}:{ventana de 2 minutos}`. Así los reintentos automáticos de `apiRequest` y la cola sin conexión **dejan de duplicar** (B2), incluso con el front viejo.
- Respuestas:
  - Si se envió en ese tiempo: `200 { message: 'Registro enviado por correo a X.', to, jobId }`, igual que hoy.
  - Si sigue pendiente: `200 { message: 'Registro en cola de envío a X.', to, jobId, state }`.
  - Sin proveedor: 503 `EMAIL_NOT_CONFIGURED`, con un mensaje correcto (B5).
  - Si el proveedor rechazó: 502 `PROVIDER_REJECTED`, con un mensaje genérico (B6).

---

## 6. Modelo de datos

### 6.1 `company_settings` (documento existente; todos los campos nuevos son opcionales)

| Campo | Tipo | Por defecto | Notas |
|---|---|---|---|
| `emailTo` | `string` | `''` | **Se mantiene.** Siempre se escribe como `recipients.map(r => r.email).join(', ')` |
| `emailRecipients` | `Array<{ id: string; label: string; email: string; auto: boolean }>` | ausente | Si no existe, se **deriva** de `emailTo` (`label = email`, `auto = true`) |
| `emailReplyTo` | `string` | ausente | Iteración 2 (en la iteración 1 se usa `EMAIL_REPLY_TO` global) |
| `sendEmail` | `boolean` | (existente) | Sigue significando "enviar al completar" |

`readRecipients(doc)` es la única forma de leer destinatarios, y sigue estas reglas:

1. Si `emailRecipients` es válido y su conjunto de correos coincide con `splitEmails(emailTo)`, se devuelve `emailRecipients`.
2. Si **no coinciden**, alguien (el root desde turnos o un front viejo) cambió `emailTo` y **`emailTo` manda**. Se reconstruye la lista con esos correos, conservando el `label` y el `auto` de los que ya existían.
3. Si no hay `emailRecipients`, se deriva de `emailTo`.

`applyFeaturesUpdate` (en la rama root, cuando llega `emailTo`) y los dos formatos del `PUT` escriben los dos campos de forma coherente. **No hace falta migración:** los documentos viejos funcionan por derivación.

### 6.2 `email_outbox` (colección nueva)

```ts
interface EmailOutboxDoc {
  _id: ObjectId
  id: string                     // 24 hex, público
  companyId: string
  kind: EmailKind
  trigger: EmailTrigger
  ref: { trackingCode?: string } // iter 2: sheetId, attachmentKey (R2)
  to: string[]                   // destinatarios resueltos al encolar (lista permitida)
  subject: string
  note?: string                  // texto plano ≤ 500
  options: { includeAttachments: boolean }
  idempotencyKey: string
  requestedBy: { user: string; role: string; verified: boolean; owner: string } // owner = companyId::user
  state: EmailJobState
  attempts: number               // 0..maxAttempts
  maxAttempts: number            // 5
  nextAttemptAt: Date
  leaseOwner?: string            // id del proceso (como session-lease)
  leaseUntil?: Date
  provider?: 'resend' | 'smtp'
  providerMessageId?: string
  lastError?: { code: EmailErrorCode; cls: ProviderErrorClass; message: string; at: Date } // message saneado ≤ 200, sin correos
  sentAt?: Date
  createdAt: Date
  updatedAt: Date
  expireAt: Date                 // createdAt + EMAIL_LOG_TTL_DAYS
}
```

Notas sobre el contenido del trabajo:

- **No se guarda el HTML ni los adjuntos.** Se generan en el momento de enviar a partir del registro, con URL firmadas nuevas (B4). Esto mantiene pequeños los documentos y reduce los datos personales copiados.
- Si el registro se borra antes de enviarse, el trabajo pasa a `failed` con `OPERATION_NOT_FOUND`.

**Índices.** Los crea `ensureEmailIndexes()` al conectar, de forma idempotente con `createIndex`, igual que `whatsapp_send_jobs`:

- `{ idempotencyKey: 1 }`, **único**.
- `{ id: 1 }`, único.
- `{ state: 1, nextAttemptAt: 1 }`, para que el procesador tome trabajos.
- `{ state: 1, leaseUntil: 1 }`, para recuperar trabajos colgados.
- `{ companyId: 1, 'ref.trackingCode': 1, createdAt: -1 }`, para el historial.
- `{ expireAt: 1 }` con `expireAfterSeconds: 0` (TTL).

### 6.3 `email_quota` (colección nueva)

`{ _id: '<companyId>:<YYYY-MM-DD Bogotá>', companyId, day, count, expireAt }`, con TTL de 3 días. También hay un documento `_id: 'GLOBAL:<día>'`. Para consumir cupo se hace un `updateOne` atómico con la condición `{ count: { $lte: limit - n } }` y `$inc: { count: n }` con `upsert`, donde `n` es el número de destinatarios. Un `E11000` en el upsert significa que no hay cupo, y la API responde 429.

### 6.4 `activity_log` (existente)

Se mantiene `correo_enviado` (ahora lo escribe el procesador al marcar `sent`) y se añade `correo_fallido`. **Cambio:** `meta.to` guarda los correos enmascarados (`c***@cliente.com`) para reducir datos personales en un registro que no tiene TTL.

---

## 7. Envío confiable con dos servidores

Decisión: **cola en Mongo con lease por trabajo, procesada por los dos servidores** ([ADR 0002](adr/0002-cola-correo-outbox-mongo.md)). A diferencia de WhatsApp, el correo no depende de una conexión con estado, así que no hace falta un dueño único por sesión. Basta con un `claim` atómico por trabajo.

### 7.1 Máquina de estados

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue (idempotente, cupo)
  queued --> sending: claim (lease 120 s, attempts++)
  retry --> sending: claim cuando nextAttemptAt <= ahora
  sending --> sent: proveedor 2xx
  sending --> retry: retryable y attempts < max (backoff)
  sending --> failed: permanent | config | attempts == max
  sending --> sending: lease vencido → otro servidor lo reclama
  failed --> queued: POST /jobs/:id/retry
  sent --> [*]
```

### 7.2 Procesador (`worker.ts`)

- Arranca en `initTrazabilidad()` después de conectar con Mongo (también en `retryMongo`), salvo que `EMAIL_WORKER=false`.
- **Tick** cada 15 s y **kick** inmediato (`setImmediate`) en el servidor que encoló, para que la latencia normal sea de 1 a 3 s.
- **Concurrencia 1 por servidor.** Deja al menos 1 s entre envíos del mismo servidor, así que con los dos servidores hay como mucho unos 2 envíos por segundo, dentro del límite de Resend. Ante un 429 se respeta `Retry-After`.
- **Claim:**

  ```js
  findOneAndUpdate(
    { $or: [
      { state: { $in: ['queued', 'retry'] }, nextAttemptAt: { $lte: now } },
      { state: 'sending', leaseUntil: { $lt: now } },
    ] },
    { $set: { state: 'sending', leaseOwner, leaseUntil: now + 120s, updatedAt }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 } },
  )
  ```

- **Timeout por envío:** 60 s con `AbortController`. Descargar los adjuntos tiene su propio presupuesto de 30 s; si se agota, se envían como enlaces.
- **Backoff:** después del intento 1, 1 min; del 2, 5 min; del 3, 15 min; del 4, 60 min. Se añade ±20 % de variación aleatoria. Si el proveedor envía `Retry-After`, se usa el mayor de los dos valores. Con 5 intentos se marca `failed`.
- **Idempotencia hacia el proveedor:** `Idempotency-Key = job.id`, el mismo en todos los intentos. Si un servidor envió y murió antes de marcar `sent`, el lease vence, otro lo reclama y Resend devuelve el resultado anterior sin enviar de nuevo (dentro de 24 h). Con SMTP la entrega es al menos una vez, y así queda documentado.
- **Despliegue:** si la instancia vieja muere en medio de un envío, el trabajo queda en `sending` hasta que vence el lease (120 s) y lo retoma otra instancia. No se pierde.
- **Sin proveedor configurado:** el trabajo **no se encola** (503 al crearlo). Si el proveedor desaparece con trabajos en cola, se marcan `failed` con `PROVIDER_CONFIG` cuando se procesan.
- **B1 queda resuelto por diseño:** ningún envío corre sin `await` dentro de una ruta. Además, el procesador envuelve todo el procesamiento en `try/catch`.

### 7.3 Envío automático (U2)

En `PATCH /complete`:

1. Se añade `sessionCanAccess` (B9).
2. El `updateOne` cambia a `{ trackingCode, status: { $ne: 'COMPLETADO' } }`. **Solo si `modifiedCount === 1`** (es decir, si el registro realmente pasó a completado) y `sendEmail === true`, se encola un trabajo con:
   - `trigger: 'auto'`
   - `to`: los destinatarios con `auto === true`
   - `idempotencyKey = sha256(companyId|auto-complete|trackingCode|completedAt)`

   Si se completa dos veces seguidas o la cola sin conexión reenvía la petición, no hay duplicado. Si se reabre y se vuelve a completar, sí sale un correo nuevo, y es lo correcto.
3. El encolado se hace con `await` y su error se captura y se registra en el log, pero **no** bloquea la respuesta de `complete`.

**Compatibilidad del cambio de filtro:** hoy `complete` sobre un registro ya completado vuelve a escribir `completedAt`. Con el filtro nuevo, en ese caso la respuesta sigue siendo `200` con el `completedAt` **existente**. El front solo usa el mensaje, así que no cambia nada visible.

### 7.4 Qué ve el usuario y comportamiento sin conexión (front)

`lib/email-send.ts`, con lógica pura y probada igual que `wa-job.ts`:

1. Al tocar "Enviar", se genera `clientRequestId = crypto.randomUUID()` y se llama `runSendInBackground({ channel: 'email', key: 'mail:op:<tc>:<ids>' })`.
2. Se hace `POST /email/operations/:tc`.
   - **Error de red:** `apiRequest` lo encola en `sync-queue`, porque la ruta no está en `NO_QUEUE_PATTERNS`, y lanza `NetworkError`. El aviso pasa a `info`: "Sin conexión: el correo se enviará al reconectar." Al reconectar, `flush` repite el POST con el **mismo** `clientRequestId`, así que no hay duplicados.
   - **Respuesta 404 sin `code`** (backend viejo): se usa como respaldo `POST /operations/:tc/send-email` (el flujo de hoy).
3. Se consulta `GET /email/jobs/:id` a los 1, 2, 3, 5 y 5 s, hasta 45 s en total.
   - `sent`: aviso `success`, "Enviado a 2 destinatario(s)".
   - `retry`, o `queued` o `sending` al terminar los 45 s: aviso `info`, "Pendiente: el servidor lo reintentará solo (próximo intento 10:42)". El trabajo sigue en el servidor aunque se cierre la app.
   - `failed`: aviso `error` con el mensaje de `error.message` y la acción **"Reintentar"**, que llama `POST /email/jobs/:id/retry`.
4. Durante la espera, `beforeunload` **no** bloquea el cierre de la app, porque el envío ya está en el servidor. Por eso `pendingKeys` se libera al recibir el 202.

---

## 8. UX en el Tracer

Es coherente con el flujo de WhatsApp (`ShareButton`, paso `'whatsapp'`, `WaContactsPicker`) y con el sistema visual actual: el correo se muestra en **índigo** (`bg-indigo-50`, `text-indigo-500`), en hojas inferiores en móvil, con objetivos táctiles de 48 px y chips de 36 px con `aria-pressed` (ver `reportes/06-diseno-tracer.md`).

### 8.1 "Enviar registro → Correo electrónico" (detalle y asistente)

- El paso `'channel'` sigue igual. Tocar "Correo electrónico" abre el **paso `'email'`**, que antes enviaba directamente:
  - Encabezado: "Elige los destinatarios".
  - Lista de `EmailRecipientsPicker`: casillas con la etiqueta y el correo debajo (truncado). **Todos vienen marcados**, igual que los chats guardados de WhatsApp.
  - Campo "Nota para el correo (opcional)", con un máximo de 500 caracteres y un contador.
  - Resumen: "Se enviará: resumen, 14 fotos, 2 adjuntos" (lo calcula el front con la operación ya cargada).
  - Botón principal: **"Enviar a N"**. Está desactivado si N es 0.
- **Estados:**
  - **Cargando:** esqueleto de 2 filas mientras llega `GET /email/recipients`, que se guarda en caché para leer sin conexión porque coincide con `/settings/` a través de `/settings/email`.
  - **Vacío:** "Tu empresa aún no tiene correos configurados." Un admin ve el botón "Ir a Configuración"; los demás ven "Pídele a un administrador que los agregue".
  - **Servidor sin configurar** (`/email/status.configured === false`): un aviso ámbar, "El correo no está disponible por ahora (falta configurar el servidor)", y el botón desactivado.
  - **Sin conexión:** se puede enviar, con la nota "Se enviará al reconectar".
  - **Backend viejo:** no aparece el selector. Se mantiene el comportamiento de hoy: "Enviar a: <emailTo>".
- En el **asistente** (`WizardPage.handleShareEmail`), el mismo selector en una hoja inferior.

### 8.2 Historial en el detalle del registro (`EmailHistory`)

Debajo de los botones de compartir hay una línea compacta por cada uno de los 3 correos más recientes:

- "✓ Enviado a compras@… · hace 5 min"
- "⏳ Pendiente (reintento 10:42)"
- "✕ No se pudo enviar: dirección rechazada [Reintentar]"

Si no hay correos, no se muestra nada. Si falla la carga del historial, se oculta sin mostrar un error.

### 8.3 Configuración → Correo (`EmailSettingsSection`, sacado de `SettingsPage`)

- Interruptor "Enviar automáticamente al completar un registro" (`sendEmail`, como hoy).
- Lista de destinatarios: etiqueta, correo, un chip "Automático" por destinatario (`auto`), un botón "Probar" (U3, solo admin) y un botón para quitar.
- Botón "Agregar destinatario" con validación en línea: "Correo no válido" o "Ya está en la lista". Máximo 20.
- Una píldora de estado del servidor: "Listo · enviando desde notificaciones.ejemplo.com · 12/100 hoy" para admin, o "Sin configurar".
- **Si el backend es viejo,** se vuelve al campo de texto actual y "Probar" aparece desactivado con la nota "Disponible al actualizar el servidor".

---

## 9. Seguridad y privacidad

| Tema | Medida |
|---|---|
| Abuso del remitente (relay abierto) | Solo envían usuarios autenticados (`requireToken`), solo **a la lista permitida** de la empresa (que edita un admin), con un **asunto fijo** generado en el servidor y solo con texto propio del registro y la nota (escapado). El cliente no puede poner HTML, asunto ni archivos externos. Hay cupos diarios por empresa y global, y `express-rate-limit` por usuario (20 cada 10 min, en memoria y por servidor; con los dos servidores el límite efectivo es el doble, lo cual se acepta). Ver [ADR 0003](adr/0003-destinatarios-lista-permitida.md) |
| Cambio de destinatarios | `PUT /settings/email` exige `admin` o `root` en sesiones verificadas (B8) y valida el formato. Cada cambio se registra en `activity_log` (`correo_destinatarios_actualizados`, con los correos enmascarados) |
| Separación entre empresas | El `companyId` del trabajo sale de `op.companyId` comprobado con `sessionCanAccess`. Las consultas de trabajos filtran por `companyId` de la sesión. Un registro de otra empresa responde 404, no 403 (no se revela que existe) |
| Inyección | Todo el texto se escapa en `render-operation.ts` (B3). Las URL de imágenes y enlaces deben ser `https:` y del almacenamiento propio (`isAllowedRemoteUrl`). Los saltos de línea se eliminan del asunto (inyección de cabeceras) |
| SSRF | Los adjuntos se siguen descargando con `safeFetch` (QA-08) y solo desde las URL guardadas en el registro |
| Secretos | `RESEND_API_KEY` con alcance solo de envío y solo para el dominio. Nunca se devuelve ni se registra en logs. Los errores del proveedor se sanean antes de guardarlos o mostrarlos (B6) |
| Enlaces en lugar de adjuntos grandes | Los archivos de más de 10 MB, o lo que pase de 25 MB en total, van como URL firmada de R2. "Ver registro" usa el enlace firmado existente (`/share/...`), que no muestra fotos. **Mejora opcional (iteración 2):** firmar el enlace con caducidad (`s` + `e`), compatible con los enlaces viejos |
| Ley 1581 de 2012 (Colombia) | Detalle en las cuatro filas siguientes |
| Ley 1581: datos que se tratan | Correos de los destinatarios (dato personal, aunque sea corporativo), nombre del operador, placas, fotos (pueden mostrar personas) y audios |
| Ley 1581: finalidad y acceso | Los destinatarios los registra el responsable (la empresa cliente), con la finalidad de recibir informes operativos. El pie del correo dice: "Recibes este correo porque <empresa> te registró como destinatario de informes de Ommex Tracer. Para dejar de recibirlos, pide a <empresa> que te retire de la lista." |
| Ley 1581: minimización | No se guarda el cuerpo del correo. El log tiene TTL de 90 días. `activity_log` guarda los correos enmascarados. En los logs de consola los correos van enmascarados |
| Ley 1581: encargado y transferencia | Resend (EE. UU.) actúa como encargado. Hay que **incluirlo en la política de tratamiento** y en los contratos con los clientes como transferencia internacional, y firmar o aceptar su DPA. Es una decisión del negocio (D3) |
| Biometría | El Tracer no maneja datos biométricos. Se verifica que ningún tipo de correo incluya datos de `biometria-facial` (dominio turnos) |

---

## 10. Riesgos y mitigaciones

| Id | Riesgo | Mitigación acotada |
|---|---|---|
| R1 | El dominio no se verifica a tiempo, o los correos llegan a spam | Usar un subdominio dedicado y DMARC en `p=none` primero. Probar con U3 en Gmail y Outlook antes de activar el front. `/email/status` deja claro el estado |
| R2 | El plan gratuito de Resend (alrededor de 100 al día) es insuficiente | Cupo global configurable. Pasar a Pro cuando haya varios clientes activos; es una decisión de costo (D2) |
| R3 | Rendimiento: lecturas grandes | El procesador lee **un** trabajo por `claim` indexado. El historial está limitado a 20 resultados con índice. El render lee **un** registro por `trackingCode` (con índice existente) |
| R4 | Memoria del servidor por adjuntos en base64 | Concurrencia 1 por servidor, tope de 25 MB por correo y buffers liberados después de enviar. Límite pico de alrededor de 60 MB |
| R5 | Envíos dobles con SMTP (sin idempotencia) | Se documenta. El lease de 120 s es mayor que el timeout de 60 s, así que solo se reclama un trabajo si el proceso murió |
| R6 | Reloj distinto entre servidores (afecta al lease) | Margen amplio (lease de 120 s frente a envío de 60 s). Se usa `Date` del servidor, igual que `session-lease.ts` |
| R7 | Las sesiones legacy (`TRAZABILIDAD_LEGACY_SESSION`, activa por defecto) se declaran admin a sí mismas | Esto ya expone otros endpoints y no lo introduce este plan. Mitigación local: registrar en el log cada `PUT /settings/email` hecho desde una sesión legacy. Recomendación: **apagar las sesiones legacy** (ver `docs/PASO-2-seguridad.md`) |
| R8 | Las imágenes de un correo enviado caducan a los 7 días (URL firmadas de R2) | Se refrescan al enviar (B4). Para que sean permanentes hace falta `R2_PUBLIC_BASE_URL` con un dominio propio, o incrustar miniaturas por CID (iteración 2, con un costo de tamaño). Es una decisión del negocio (D5) |
| R9 | Front viejo en caché de la PWA | El endpoint viejo se mantiene y ahora es idempotente por ventana de tiempo (§5.9) |

---

## 11. Plan de trabajo

### 11.1 Orden y entregas entre carriles

```mermaid
sequenceDiagram
  participant B as backend-dev
  participant F as fullstack-ui
  B->>F: Día 0 (2 h): contratos §5 congelados + tipos TS en este doc + JSON de ejemplo (mock)
  par Día 1
    B->>B: provider, render (escape), recipients, outbox, quota, worker + tests
    F->>F: email-api/email-send (con mocks), EmailRecipientsPicker, EmailSettingsSection
  end
  B->>F: Día 1 tarde: rama con /email/* desplegable en entorno de prueba
  par Día 2
    B->>B: complete/send-email (compat), settings PUT/GET, índices, B1–B9
    F->>F: integrar ShareButton/Wizard/Detalle, EmailHistory, compatibilidad backend viejo
  end
  B->>F: Día 2: despliegue backend (2 servidores) + variables + prueba U3
  F->>F: Día 2: despliegue Vercel tras verificar /email/status configured
```

### 11.2 Carril backend-dev

1. `lib/email/provider.ts`: Resend con `Idempotency-Key`, `AbortSignal` y clasificación de errores; SMTP; `selectProvider` sin remitente por defecto.
2. `lib/email/render-operation.ts`: mover el render desde `email.ts`, escapar todo, nota, pie de la Ley 1581, enlace `TRACER_PUBLIC_URL` y tope de imágenes. `refreshPhotoUrls` antes de renderizar.
3. `lib/email/attachments.ts`: topes de 10 MB por archivo y 25 MB en total; lo que exceda va como enlace.
4. `lib/email/recipients.ts`: validación, `readRecipients` con reconciliación y lista permitida.
5. `lib/email/outbox.ts` y `quota.ts`, con persistencia inyectada (como `createJobStore`) para probarlos sin Mongo, más `ensureEmailIndexes`.
6. `lib/email/worker.ts` y arranque en `index.ts` (respetando `EMAIL_WORKER`).
7. `routes/email.ts`: `status`, `recipients`, `operations/:tc`, `jobs/:id`, `jobs?trackingCode`, `jobs/:id/retry` y `test`, montado con `protectedRoute`.
8. `operations.ts`: en `complete`, `sessionCanAccess`, filtro de transición y `enqueueAuto` (B1, B9). En `send-email`, compatibilidad con `outbox` y `processNow` (B2, B5, B6).
9. `settings.ts`: `GET` y `PUT /email` ampliados, con rol y validación (B8). `applyFeaturesUpdate` debe mantener coherentes `emailTo` y `emailRecipients`.
10. `email.ts`: se queda como fachada (`sendOperationEmail` usa el outbox) para no romper importaciones.

**Pruebas (`node:test`, archivos `*.test.ts` junto a cada módulo):**

- **Render:** un comentario con `<script>` o `"` sale escapado; un asunto sin saltos de línea; el tope de imágenes.
- **Recipients:** `emailTo` viejo, reconciliación cuando el root cambia `emailTo`, duplicados y correos inválidos.
- **Outbox (persistencia falsa):**
  - El mismo `clientRequestId` devuelve el mismo trabajo.
  - Dos `claim` concurrentes: solo uno gana.
  - Un lease vencido se reclama.
  - Backoff y `Retry-After`.
  - `failed` al llegar a 5 intentos.
  - `config` y `permanent` no se reintentan.
  - Reintentar solo desde `failed`.
- **Quota:** el límite se respeta con `n` destinatarios.
- **Provider:** clasificación por código HTTP (con `fetch` simulado) y que no haya remitente por defecto.
- **Rutas:**
  - 404 entre empresas.
  - 403 de rol en `PUT` y `test`.
  - `PUT` sin cambios con rol operativo da 200.
  - `complete` dos veces encola un solo correo.
  - Un `send-email` viejo repetido dentro de 2 minutos produce un solo trabajo.
- **Regresión de B1:** un proveedor que lanza un error dentro de `complete` no provoca un rechazo sin capturar. La prueba registra `process.on('unhandledRejection')` y comprueba que no se dispara.
- `npx tsc --noEmit -p .` y `npm test` en verde (hoy `tsc` está limpio).

**Criterios de aceptación (backend):**

- Con Resend configurado, `POST /email/operations/:tc` responde 202 en menos de 500 ms, y el correo llega en menos de 10 s.
- Al apagar el servidor principal durante un envío, el de respaldo lo completa sin duplicar.
- Resend en 429 o 5xx: el trabajo queda en `retry`, se reintenta solo, y el proceso **no** cae.
- Remitente sin verificar (403): el trabajo queda en `failed`, con `PROVIDER_CONFIG` y el mensaje "El dominio de envío no está verificado. Avisa al administrador".
- Un front viejo sigue funcionando y deja de duplicar.
- Los documentos de `company_settings` sin `emailRecipients` funcionan sin migración.

### 11.3 Carril fullstack-ui

1. `lib/email-api.ts`: tipos de §5.1, wrappers y sondeo de `GET /email/status`, guardado por sesión. Un 404 sin `code` activa el modo compatibilidad.
2. `lib/email-send.ts`: crear, consultar y mostrar el resultado, con respaldo al endpoint viejo. Pruebas con dependencias inyectadas (como `wa-job.test.ts`): `sent`, `retry`, `failed` con acción, red caída (`NetworkError` da aviso `info`) y backend viejo.
3. `components/EmailRecipientsPicker.tsx`: estados cargando, vacío, sin configurar y sin conexión. Accesibilidad: etiquetas, `aria-pressed` y foco al abrir.
4. `pages/OperationDetailPage.tsx`: paso `'email'` en `ShareButton`. `pages/WizardPage.tsx`: `handleShareEmail` usa el selector.
5. `components/EmailHistory.tsx` en el detalle.
6. `components/EmailSettingsSection.tsx` en `SettingsPage`: lista, `auto`, "Probar" y estado. Guardar con el `PUT` nuevo, o con el formato viejo si el backend es viejo.
7. `operation-share.ts`: `sendOperationEmailInBackground(trackingCode, { recipientIds, note })`, manteniendo la firma vieja con valores por defecto.
8. Pruebas: `npm test` del front, más pruebas manuales en iPhone Safari (PWA) y Android Chrome, con conexión, en modo avión (encolar y reenviar al volver) y con un backend viejo (contra producción antes de desplegar).

**Criterios de aceptación (front):**

- Elegir 2 de 3 destinatarios y añadir una nota: llega un solo correo a los 2, con la nota.
- En modo avión el aviso dice "se enviará al reconectar". Al volver la conexión llega **un solo** correo.
- Doble toque en "Enviar": un solo trabajo (`deduped`).
- Un correo fallido muestra "Reintentar" y funciona.
- Con el backend viejo, todo funciona como hoy y no aparece ningún error nuevo.
- Configuración: un correo inválido se rechaza en línea, "Probar" entrega, y un operativo que guarda la Configuración no recibe 403.

### 11.4 Orden de despliegue

1. **DNS y Resend.** Se puede hacer en paralelo y desde hoy: subdominio, DKIM, SPF y DMARC `p=none`, y una clave de solo envío.
2. **Backend** en **los dos servicios de Render** (primero el principal y después el de respaldo), con las variables de §4.2 **iguales** en los dos. Las versiones mezcladas durante el despliegue no causan problemas: el servidor viejo no procesa la cola y el nuevo sí.
3. Verificar en producción: `GET /email/status`, hacer U3 a una cuenta interna, completar un registro de prueba con `sendEmail` y revisar los logs (sin `unhandledRejection`).
4. **Frontend** en Vercel. La PWA se actualiza con `UpdateBanner`.
5. **Vuelta atrás:**
   - Frontend: el anterior sigue funcionando con el backend nuevo.
   - Backend: el endpoint viejo no cambia de contrato. Los trabajos `queued` en Mongo se procesan al volver a desplegar la versión nueva. Si se vuelve a la versión anterior, se quedan sin procesar hasta su TTL, y se acepta.

### 11.5 Fuera de esta iteración (backlog ordenado)

1. U5, Excel de una tabla (subida a R2 y `kind: 'sheet-xlsx'`).
2. U4, códigos no encontrados (CSV en el servidor).
3. Vista previa HTML (`GET /email/operations/:tc/preview`).
4. Webhooks de Resend (`delivered`, `bounced`, `complained`): estado "entregado" y desactivar automáticamente los destinatarios que rebotan.
5. U6, conteo cerrado.
6. `replyTo` por empresa o por el usuario que envía.
7. Enlace público con caducidad.
8. Destinatarios libres con bandera del root y cupo propio.
9. Contactos de empresa unificados (teléfono y correo) para WhatsApp y correo.

---

## 12. Decisiones que debe tomar o configurar el usuario

| Id | Decisión o tarea | Recomendación |
|---|---|---|
| D1 | **Dominio de envío** y quién administra el DNS | Un subdominio como `notificaciones.<dominio-de-Ommex/Klock>` para enviar en nombre de Ommex. La marca blanca por cliente (dominio propio de cada empresa) queda fuera |
| D2 | **Plan de Resend** (gratuito, con unos 100 al día, o Pro, con unos 20 USD al mes) | Empezar con el gratuito para la iteración 1 y el piloto. Pasar a Pro cuando haya más de 2 o 3 empresas con envío automático |
| D3 | Incluir a Resend como encargado (transferencia internacional) en la política de datos y los contratos | Necesario antes de activar el servicio para clientes |
| D4 | ¿El envío **manual** debe depender del permiso del root (`sendEmail`)? Hoy no depende | Mantenerlo así en la iteración 1 (compatibilidad) y revisarlo después |
| D5 | ¿Fotos permanentes en el correo? Requiere `R2_PUBLIC_BASE_URL` con un dominio propio (las fotos serían públicas si se conoce la URL) o miniaturas incrustadas | Mantener las URL firmadas y el enlace "Ver registro" en la iteración 1. Decidirlo con el negocio |
| D6 | Configurar `TRACER_PUBLIC_URL`, `RESEND_FROM` y, opcionalmente, `EMAIL_REPLY_TO` en los **dos** servicios de Render | Obligatorio para el despliegue |
| D7 | Apagar las sesiones legacy (`TRAZABILIDAD_LEGACY_SESSION=false`) | Recomendado; está fuera de este cambio |
