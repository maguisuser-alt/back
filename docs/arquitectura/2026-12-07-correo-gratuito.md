# Envío de correo 100 % gratuito: servicio común de correo para toda la app

- **Fecha:** 2026-12-07
- **Autor:** arquitectura (Ommex/Klock)
- **Repo:** `back/backend` (servicio común en `src/core/email/`; primer consumidor: `src/domains/trazabilidad`)
- **Actualiza:** [2026-12-07-correo-tracer.md](2026-12-07-correo-tracer.md) (plan previo) con la restricción "100 % gratis".
- **ADR:**
  - [0004: proveedor de correo gratuito (Brevo por API HTTP) y servicio común](adr/0004-correo-gratuito-brevo-servicio-comun.md). **Reemplaza a** [0001](adr/0001-proveedor-correo-resend.md).
  - [0002: cola `email_outbox`](adr/0002-cola-correo-outbox-mongo.md) y [0003: lista permitida de destinatarios](adr/0003-destinatarios-lista-permitida.md) siguen vigentes como **propuesta para una iteración posterior**.
- **Estado:** propuesta para que `backend-dev` la implemente. Este documento no cambia código.

---

## 0. Resumen

- **Proveedor principal: Brevo (plan Free) por su API HTTP (HTTPS, puerto 443).**
  - Es el único de la comparación que reúne a la vez 300 correos al día gratis y sin vencimiento, un remitente **sin dominio propio** (basta verificar un buzón) y que funcione en Render Free, que bloquea el SMTP saliente.
- **Alternativa y respaldo opcional:**
  - **Sin dominio propio:** Mailjet (200 al día, también con remitente de un solo buzón).
  - **Con dominio propio:** Resend (100 al día; ya está integrado y admite `Idempotency-Key`).
- **Gmail SMTP con nodemailer:** solo para desarrollo local, porque en Render Free no conecta.
- **Diseño:**
  - Un servicio común `sendEmail(msg)` en `src/core/email/` que **nunca rechaza la promesa**: devuelve un resultado tipado `{ ok: true | false }` con errores clasificados (`config`, `permanent`, `retryable`).
  - Adaptadores intercambiables por variable de entorno: `brevo`, `resend`, `mailjet`, `smtp`, `console` y `file`.
  - Plantillas con escape automático de HTML y versión de texto.
  - Reintentos cortos en el mismo proceso y respaldo opcional a un segundo proveedor.
  - Endpoint de prueba solo para root o `ADMIN_TOKEN`.
- **Corrige:**
  - El `void sendOperationEmail(...)` sin `catch` (B1), que puede terminar el proceso.
  - La inyección de HTML en el correo del registro (B3).
  - Los mensajes 503 y 500 engañosos o que filtran detalles internos (B5 y B6).
  - El remitente `onboarding@resend.dev` por defecto (B7).
  - Los adjuntos sin tope (B10), que ahora se ajustan al límite de cada proveedor.
- **Queda para después:**
  - La cola `email_outbox` (ADR 0002).
  - La lista de destinatarios con nombre (ADR 0003).
  - La UI nueva del plan previo.
  - Los cupos en Mongo y los correos de turnos y academia.

> **Aviso de verificación.** En esta sesión la red no permitió abrir `render.com`, `resend.com` ni `brevo.com`. Las cifras de la §2 vienen del conocimiento disponible hasta mediados de 2026 y llevan su URL oficial para confirmarlas. **Antes de crear las cuentas, el usuario o `backend-dev` deben abrir esas URL y confirmar los límites.** El diseño no depende de las cifras exactas: los límites del proveedor se configuran por adaptador.

---

## 1. Análisis del entorno actual (verificado en el código)

### 1.1 Despliegue

| Pieza | Evidencia | Consecuencia para el correo |
|---|---|---|
| Backend en Render, **`plan: free`**, región `oregon`, Docker | `back/render.yaml` (servicio `ommex-backend`) | En Render Free el SMTP saliente (25, 465 y 587) está bloqueado (§2.1). Solo sirven las **API HTTP** |
| Dos servidores: `ommex-backend.onrender.com` (principal) y `ommex-backend-2ea0.onrender.com` (respaldo, `WHATSAPP_ROLE=relay`) | URL en el código de los frontends y en los docs | **Las variables de correo deben estar en los dos servidores.** El correo no tiene estado de sesión, así que los dos pueden enviar sin pasar por el principal (no hace falta usar el relay como en WhatsApp) |
| IP de salida de Render Free compartida y variable | Plataforma | Si el proveedor tiene una **lista de IP autorizadas** (Brevo la tiene), hay que desactivarla |
| Frontends en Vercel: `asignacion-register.vercel.app`, `ommex-tracer.vercel.app`, `academia-product*.vercel.app` | CORS en `src/app.ts` (`/\.vercel\.app$/`, `/\.onrender\.com$/`) y en los `vercel.json` | **No hay dominio propio configurado** en ningún repo. `klock.miempresa.com` solo aparece como ejemplo en la documentación |
| `.env.example` del backend | Sección `# ── Email ──`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `RESEND_API_KEY`, `RESEND_FROM` | Hoy no hay variables genéricas (`EMAIL_*`) ni de Brevo |
| Variables que ya existen en Render (solo los nombres) | Lo informó quien pidió la tarea | `RESEND_API_KEY`, `RESEND_FROM`, `SMTP_*` y `APP_PUBLIC_URL`. No sabemos si `RESEND_FROM` usa un dominio verificado o `@resend.dev`. El nuevo `GET /admin/email/status` lo mostrará (§8.1) sin revelar secretos |

**Conclusión sobre el dominio.** No hay evidencia de un dominio propio, así que **el escenario por defecto es "sin dominio"**. Si el usuario tiene uno, aunque sea el del correo corporativo, aplica el escenario B de la §3. Un dominio cuesta entre 1 y 15 USD al año, y eso rompe el "100 % gratis". No se recomiendan los dominios gratuitos (eu.org, subdominios comunitarios), porque tardan semanas en aprobarse y no son confiables.

### 1.2 Quién envía correo hoy

Resultado de `grep -rniE "sendMail|resend|nodemailer|smtp" src`:

| Uso | Dónde | Estado |
|---|---|---|
| Informe de un registro **al completarlo** (automático) | `domains/trazabilidad/routes/operations.ts:1528`, `void sendOperationEmail(settings.emailTo, opForEmail)` | **B1:** promesa sin `catch`. `sendWithResend` lanza una excepción ante cualquier respuesta distinta de 2xx (`email.ts:155`), no hay `process.on('unhandledRejection')` en `src/` y en Node 22 eso **termina el proceso** |
| Informe de un registro **manual** | `operations.ts:2116-2172`, `POST /api/operations/:trackingCode/send-email` | Síncrono. El 503 menciona solo SMTP (B5) y el 500 devuelve el texto de Resend (B6) |
| Construcción y transporte | `domains/trazabilidad/lib/email.ts` (191 líneas) | Resend por `fetch` y SMTP con nodemailer. HTML sin escapar (B3) y remitente por defecto `onboarding@resend.dev` (B7) |

**Turnos y academia no envían correo.** Guardan `correo` de usuarios y empresas (`turnos/routes/auth.ts`, `users.ts`), pero:

- Las invitaciones son **enlaces** (`academia/routes/academic.ts:643`, `/registro-integrante/:token`).
- El cambio de contraseña lo hace root a mano (`turnos/routes/root.ts:460`, `academia/routes/root.ts:209`).

Por eso el servicio va en `src/core/` (común) y deja **reservadas** las categorías de esos dominios, pero no las implementa en esta iteración.

### 1.3 Volumen estimado

| Disparo | Frecuencia | Estimación |
|---|---|---|
| Automático al completar (`sendEmail === true`, apagado por defecto y activado por root) | 1 correo por registro completado × destinatarios en `emailTo` | Por empresa activa: 10 a 40 registros al día × 1 a 3 destinatarios |
| Manual (Compartir → Correo) | A demanda | 0 a 10 al día por empresa |
| Prueba (nuevo endpoint) | Puntual | Menos de 10 al día |
| Turnos y academia | No existen hoy | 0 (en el futuro, recuperación de contraseña o bienvenida: pocos al día) |

Con la escala actual (pocas empresas y pocas con el envío automático activo):

- **Volumen típico:** de 20 a 80 correos al día.
- **Pico realista:** de 120 a 150 (3 empresas × 25 registros × 2 destinatarios).

Los proveedores cuentan **por destinatario**, así que un correo a 3 personas cuenta como 3. Esto descarta Resend Free (100 al día) como única opción en el pico y deja holgura con Brevo (300 al día). Si se suma Mailjet como respaldo, el total gratuito llega a unos 500 al día.

---

## 2. Comparación de proveedores con capa gratuita

### 2.1 Restricción de plataforma: Render Free y SMTP

Render anunció que, **desde el 26 de septiembre de 2025, los servicios web Free no pueden abrir conexiones salientes a los puertos SMTP 25, 465 y 587**. Los planes de pago sí pueden. Fuentes: <https://render.com/docs/free> (sección de limitaciones de red saliente) y <https://render.com/changelog>. *No se pudo abrir en esta sesión; hay que confirmarlo.*

El propio código ya lo anotaba (`email.ts:107-108`). Consecuencias:

- **Gmail SMTP o cualquier SMTP con nodemailer no sirve en producción** mientras el backend esté en Render Free. Solo sirve en local.
- El puerto 2525, que algunos proveedores ofrecen, no figura en la lista bloqueada, pero **no se usa**. Depende de una omisión de Render que puede cambiar, y las API HTTP son más simples.
- El adaptador SMTP avisa en `status` cuando detecta Render (`process.env.RENDER === 'true'`), y traduce los errores `ETIMEDOUT` y `ECONNREFUSED` al conectar en `SMTP_BLOCKED` (`config`).

### 2.2 Tabla comparativa

Datos de 2026 a confirmar en cada URL. "Sin dominio" significa que permite remitente de un solo buzón verificado, incluido Gmail.

| Proveedor | Capa gratuita | ¿Exige dominio propio? | API / SMTP | ¿Funciona en Render Free? | Marca en el pie | Otros | Fuente |
|---|---|---|---|---|---|---|---|
| **Brevo** (antes Sendinblue) | **300 correos al día**, sin vencimiento | **No.** Permite verificar un solo remitente con un enlace. Recomienda autenticar el dominio (DKIM y DMARC) | **API HTTP** `POST https://api.brevo.com/v3/smtp/email` y SMTP | **Sí** (API 443) | En las **campañas** del plan Free, sí. En transaccionales por API, a confirmar con el correo de prueba | Lista de **IP autorizadas** que puede bloquear las IP variables de Render (hay que desactivarla). La cuenta nueva puede requerir activar la parte transaccional. Empresa en la UE (Francia) | <https://www.brevo.com/pricing/>, <https://developers.brevo.com/reference/sendtransacemail> |
| **Mailjet** | **200 al día** (6.000 al mes) | **No.** Remitente de un solo buzón validado | API HTTP v3.1 `POST https://api.mailjet.com/v3.1/send` y SMTP | **Sí** (API 443) | **Sí:** marca de Mailjet en el plan Free (a confirmar) | Retención de estadísticas corta. Empresa de la UE (grupo Sinch) | <https://www.mailjet.com/pricing/>, <https://dev.mailjet.com/email/guides/send-api-v31/> |
| **Resend** (ya integrado) | **100 al día** (3.000 al mes), 1 dominio | **Sí, para enviar a terceros.** Con `onboarding@resend.dev` solo entrega al dueño de la cuenta | API HTTP y SMTP | **Sí** (API 443) | No | `Idempotency-Key` de 24 h. Unas 2 peticiones por segundo por defecto. EE. UU. | <https://resend.com/pricing>, <https://resend.com/docs/api-reference/introduction>, <https://resend.com/docs/dashboard/emails/idempotency-keys> |
| SMTP2GO | Unos 1.000 al mes y 200 al día | Sí (remitente verificado y dominio recomendado) | API HTTP y SMTP (incluido el 2525) | Sí (API) | No | Cuota mensual baja | <https://www.smtp2go.com/pricing/> |
| MailerSend | Plan gratuito reducido (unos cientos al mes desde 2025; a confirmar) | **Sí** (dominio verificado) | API HTTP y SMTP | Sí (API) | No | Sin dominio no sirve | <https://www.mailersend.com/pricing> |
| Gmail SMTP con nodemailer | Unos 500 destinatarios al día (cuenta personal). Workspace es de pago | No (envía como la propia cuenta) | **Solo SMTP** (587 o 465) con contraseña de aplicación y verificación en 2 pasos | **No** (SMTP bloqueado) | No | Ideal para **pruebas locales** | <https://support.google.com/mail/answer/22839>, <https://support.google.com/accounts/answer/185833> |
| Twilio SendGrid | Desde 2025 ya no hay plan gratuito permanente (solo prueba) | Sí | API y SMTP | Sí (API) | No | No es gratis | <https://sendgrid.com/en-us/pricing> |
| Amazon SES | Capa gratuita limitada a los primeros 12 meses o a créditos. Modo sandbox | Sí (identidad verificada y salir del sandbox) | API y SMTP | Sí (API) | No | **No es gratis de forma permanente** e implica IAM y SNS | <https://aws.amazon.com/ses/pricing/> |
| Postmark | 100 al mes (cuenta de desarrollador) | Sí | API y SMTP | Sí | No | Cuota insuficiente | <https://postmarkapp.com/pricing> |

### 2.3 Entregabilidad sin dominio propio (riesgo principal)

Enviar `From: algo@gmail.com` desde los servidores de Brevo o Mailjet **no queda alineado con DMARC**: el DKIM es del proveedor y el SPF es de su dominio de rebote. Gmail publica una política DMARC poco estricta, así que los correos suelen entregarse, pero pueden ir a **spam**, sobre todo en Outlook y Hotmail. Algunos proveedores desaconsejan o reescriben los remitentes de dominios gratuitos.

Mitigaciones sin costo:

- Remitente de un **buzón dedicado**, por ejemplo una cuenta Gmail de la empresa solo para notificaciones, con nombre visible claro: `Ommex Notificaciones`.
- Asunto y cuerpo sobrios, **siempre con versión de texto**, sin acortadores de URL y con pocas imágenes externas.
- `Reply-To` a un buzón que se revise.
- Probar con el endpoint de prueba hacia Gmail **y** Outlook antes de activar el envío automático (criterio de aceptación CA-10).

Si aun así los correos caen en spam, **la única mejora real es autenticar un dominio**. Pasar al escenario B no cambia código: solo cambian las variables.

---

## 3. Decisión

| Escenario | Principal | Respaldo opcional (`EMAIL_FALLBACK_PROVIDER`) | Local y pruebas |
|---|---|---|---|
| **A. Sin dominio propio (hoy)** | **Brevo** (API HTTP), remitente de un buzón verificado | **Mailjet**, con el mismo buzón verificado (200 al día más) | `console` (por defecto en desarrollo), `file` o Gmail SMTP |
| **B. Con dominio propio** (si existe o se compra) | **Brevo** con el dominio autenticado (DKIM y DMARC), 300 al día | **Resend** con el mismo dominio verificado (100 al día, con idempotencia) | Igual |

Por qué Brevo y no Resend, que ya está integrado:

- **Resend sin dominio no entrega a terceros.** No hay evidencia de un dominio propio.
- **Brevo da tres veces el cupo diario gratuito** (300 frente a 100), lo que cubre el pico estimado.

Mailjet queda como respaldo y no como principal porque tiene menos cupo y añade su marca en el plan Free.

Reglas de la decisión:

- **Un solo proveedor activo a la vez.** El respaldo solo se usa cuando el principal falla con un error **reintentable** (caída, 5xx, 429 o cupo diario agotado) y nunca ante errores de configuración o permanentes, para no esconder una mala configuración. Viene apagado por defecto.
- **Cero dependencias nuevas.** Brevo, Mailjet y Resend se llaman con `fetch` nativo (Node 22). `nodemailer`, que ya está en `package.json`, se queda solo para el adaptador SMTP.
- **Compatibilidad del despliegue.** Si nadie define `EMAIL_PROVIDER` ni `BREVO_API_KEY`, la selección automática mantiene **Resend** mientras exista `RESEND_API_KEY`, igual que hoy. Desplegar el backend no cambia nada hasta que se configuren las variables de Brevo.

Detalle y alternativas en el [ADR 0004](adr/0004-correo-gratuito-brevo-servicio-comun.md).

---

## 4. Arquitectura del servicio común

### 4.1 Ubicación de los archivos

`src/core/` ya es la capa común de los tres dominios (`config.ts`, `errors.ts`, `mongo.ts` y otros), así que el servicio va ahí. No se crea `src/shared/`.

```
back/backend/src/core/email/
  index.ts              ← API pública: sendEmail, getEmailService, getEmailStatus, defineTemplate, html, tipos
  types.ts              ← tipos públicos (§5.1)
  errors.ts             ← EmailProviderError, códigos, mensajes en español (§5.3)
  address.ts            ← parseAddress, normalizeEmail, isValidEmail, maskEmail
  validate.ts           ← validateMessage(msg, caps) → NormalizedEmail | EmailFailure
  config.ts             ← readEmailConfig(env) PURO → EmailConfig + issues/warnings (§7)
  html.ts               ← escapeHtml, html`` (etiqueta con escape), raw(), safeUrl, htmlToText, layout()
  templates.ts          ← defineTemplate + plantilla 'system.test'
  retry.ts              ← computeDelay(attempt, retryAfterMs, random), isRetryable
  service.ts            ← createEmailService(deps): reintentos, respaldo, dedupe, redirección, logs
  providers/
    brevo.ts  resend.ts  mailjet.ts  smtp.ts  console.ts  file.ts
  *.test.ts / providers/*.test.ts
back/backend/src/domains/trazabilidad/
  lib/email.ts                      ← se queda como FACHADA: sendOperationEmail(to, op) → SendEmailResult (nunca rechaza)
  lib/email-templates/operation-report.ts ← buildOperationHtml/Text MOVIDO desde email.ts, con html`` (escape)
  routes/admin-email.ts             ← GET /status, POST /test (montado dentro de adminRouter)
  routes/operations.ts              ← solo 2 cambios puntuales (§10)
```

`core/index.ts` **no** reexporta `email/`, porque eso arrastraría nodemailer a todo lo que importe `core`. Los consumidores importan `../../core/email/index.js`.

### 4.2 Flujo

```mermaid
flowchart LR
  subgraph Dominios
    T[trazabilidad: sendOperationEmail] --> S
    A[admin-email: POST /test] --> S
    F[turnos/academia: futuro] -.-> S
  end
  S[core/email sendEmail] --> V[validate + plantilla ya renderizada]
  V --> D{dedupe idempotencyKey en memoria}
  D -->|nuevo| R[bucle de reintentos]
  R --> P{adaptador principal}
  P -->|HTTPS 443| BR[Brevo]
  P -.->|config alternativa| RS[Resend] & MJ[Mailjet]
  P -.->|solo local| SM[SMTP Gmail]
  P -.->|desarrollo| CO[console / file]
  R -->|falla retryable y hay respaldo| FB[adaptador de respaldo]
  R --> RES[SendEmailResult ok:true/false]
```

### 4.3 Responsabilidades

| Capa | Hace | No hace |
|---|---|---|
| **Dominio** (por ejemplo `trazabilidad/lib/email.ts`) | Decide **a quién y qué** (destinatarios permitidos y datos), elige la plantilla, prepara los adjuntos según `capabilities()` y traduce el resultado a HTTP | No conoce el proveedor ni construye peticiones HTTP a Brevo o Resend |
| **Servicio** (`core/email/service.ts`) | Valida, normaliza, aplica la redirección de prueba, deduplica, reintenta, usa el respaldo, registra logs con correos enmascarados y **nunca rechaza** | No decide destinatarios ni conoce los registros ni las empresas |
| **Adaptador** (`providers/*.ts`) | Traduce `NormalizedEmail` al formato del proveedor y **clasifica** los errores con `EmailProviderError` | No reintenta ni registra logs de negocio |

---

## 5. Contrato del servicio (TypeScript)

### 5.1 Tipos públicos (`core/email/types.ts`)

```ts
export type EmailProviderName = 'brevo' | 'resend' | 'mailjet' | 'smtp' | 'console' | 'file'

export interface EmailAddress {
  email: string            // se normaliza a minúsculas en el dominio; local-part se conserva
  name?: string            // nombre visible; sin \r \n " < >
}
/** 'a@b.com', 'Nombre <a@b.com>' o { email, name }. */
export type EmailAddressInput = string | EmailAddress

export interface EmailAttachment {
  filename: string                 // se sanea: sin rutas, sin \r\n, ≤ 120 caracteres
  content: Buffer | string         // string = base64
  contentType?: string             // p. ej. 'application/pdf'; si falta, lo infiere el proveedor
}

/** Categoría para logs, tags y (futuro) cupos. Evita texto libre. */
export type EmailCategory =
  | 'system.test'
  | 'tracer.operation-report'        // manual
  | 'tracer.operation-auto'          // al completar
  // reservadas (no implementadas en esta iteración):
  | 'turnos.password-reset' | 'turnos.welcome' | 'academia.invitation'

export interface EmailMessage {
  category: EmailCategory
  to: EmailAddressInput | EmailAddressInput[]
  cc?: EmailAddressInput[]
  bcc?: EmailAddressInput[]
  replyTo?: EmailAddressInput      // si falta: EMAIL_REPLY_TO
  subject: string                  // 1..200, sin \r \n (se rechaza, no se limpia)
  html?: string                    // al menos uno de html/text
  text?: string                    // si falta y hay html → htmlToText(html)
  attachments?: EmailAttachment[]
  /** Clave estable para no enviar dos veces lo mismo (8..128, [A-Za-z0-9:_.-]). */
  idempotencyKey?: string
  /** Etiquetas sin datos personales. Claves y valores: [A-Za-z0-9_-], ≤ 50 caracteres, máx. 5. */
  tags?: Record<string, string>
}

export interface SendEmailOptions {
  /** Intentos máximos con el proveedor principal (1..5). Por defecto EMAIL_MAX_ATTEMPTS (3). */
  maxAttempts?: number
  /** Timeout por intento en ms. Por defecto EMAIL_TIMEOUT_MS (15000). */
  timeoutMs?: number
  /** Tiempo total máximo (reintentos y respaldo incluidos). Por defecto 45000. */
  deadlineMs?: number
  /** Permite usar EMAIL_FALLBACK_PROVIDER. Por defecto true. */
  allowFallback?: boolean
  signal?: AbortSignal
}

export type EmailErrorKind = 'config' | 'permanent' | 'retryable'

export type EmailErrorCode =
  // config: el operador del sistema debe actuar (no se reintenta)
  | 'EMAIL_DISABLED'          // no hay proveedor (EMAIL_PROVIDER=disabled o nada configurado en producción)
  | 'CONFIG_INVALID'          // faltan variables (p. ej. EMAIL_FROM) o valores inválidos
  | 'PROVIDER_AUTH'           // 401/403 por clave, IP no autorizada o cuenta sin activar
  | 'SENDER_NOT_VERIFIED'     // remitente o dominio no verificado en el proveedor
  | 'SMTP_BLOCKED'            // no conecta al puerto SMTP (Render Free)
  // permanent: el mensaje no se enviará aunque se repita
  | 'INVALID_MESSAGE'         // validación local (asunto, cuerpo, tags, clave)
  | 'INVALID_RECIPIENT'       // dirección mal formada (validación local)
  | 'TOO_MANY_RECIPIENTS'
  | 'ATTACHMENTS_TOO_LARGE'   // supera capabilities.maxAttachmentBytes
  | 'RECIPIENT_REJECTED'      // el proveedor rechazó el destinatario (bloqueado, rebote previo, SMTP 550)
  | 'PROVIDER_REJECTED'       // 400/422 del proveedor por otra causa
  // retryable: puede funcionar más tarde
  | 'RATE_LIMITED'            // 429 por ritmo
  | 'QUOTA_EXCEEDED'          // cupo diario o mensual del plan gratuito agotado
  | 'PROVIDER_UNAVAILABLE'    // 5xx
  | 'NETWORK'                 // DNS, ECONNRESET, fetch TypeError
  | 'TIMEOUT'                 // venció timeoutMs (ambiguo: pudo enviarse)
  | 'UNKNOWN'                 // excepción inesperada (kind 'retryable', pero no se reintenta en el proceso)

export interface EmailFailure {
  code: EmailErrorCode
  kind: EmailErrorKind
  /** Mensaje en español apto para el usuario final. Nunca incluye el texto del proveedor ni secretos. */
  message: string
  provider?: EmailProviderName
  providerStatus?: number          // HTTP o código SMTP
  retryAfterMs?: number
  /** Detalle técnico saneado (≤ 200 caracteres, correos enmascarados). Solo para logs y el endpoint de admin. */
  detail?: string
}

export type SendEmailResult =
  | {
      ok: true
      provider: EmailProviderName
      messageId?: string
      attempts: number              // total, incluidos los del respaldo
      durationMs: number
      fallbackUsed: boolean
      deduped: boolean              // true = se devolvió un envío previo con la misma idempotencyKey
      redirectedTo?: string[]       // si EMAIL_REDIRECT_TO está activo (correos enmascarados)
    }
  | {
      ok: false
      provider: EmailProviderName | null
      error: EmailFailure
      attempts: number
      durationMs: number
      fallbackUsed: boolean
    }

export interface ProviderCapabilities {
  maxRecipients: number            // to + cc + bcc
  maxAttachmentBytes: number       // suma de adjuntos ANTES de base64
  idempotency: boolean             // admite clave de idempotencia nativa
}

export interface EmailStatus {
  configured: boolean
  mode: 'live' | 'test'            // test = console/file o EMAIL_REDIRECT_TO activo
  provider: EmailProviderName | null
  fallback: EmailProviderName | null
  from?: string                    // "Nombre <correo>" (no es secreto; solo lo ve admin)
  fromDomain?: string
  replyTo?: string
  capabilities?: ProviderCapabilities
  issues: Array<{ code: 'NO_PROVIDER' | 'FROM_MISSING' | 'MISSING_VAR' | 'INVALID_VALUE'; variable?: string; message: string }>
  warnings: Array<{ code: EmailWarningCode; message: string }>
}
export type EmailWarningCode =
  | 'RESEND_SANDBOX_FROM'          // remitente @resend.dev: solo entrega al dueño de la cuenta
  | 'FREE_MAIL_SENDER'             // remitente @gmail/@hotmail/@outlook/@yahoo vía proveedor: puede ir a spam
  | 'SMTP_ON_RENDER'               // provider smtp con RENDER=true: puertos bloqueados en Free
  | 'TEST_PROVIDER_IN_PRODUCTION'  // console/file con NODE_ENV=production
  | 'REDIRECT_ACTIVE'              // EMAIL_REDIRECT_TO definido
  | 'LEGACY_FROM_VARIABLE'         // se usa RESEND_FROM/SMTP_FROM en lugar de EMAIL_FROM
```

### 5.2 Funciones públicas (`core/email/index.ts`)

```ts
/** Envía un correo con el proveedor configurado. NUNCA rechaza: cualquier excepción se convierte en { ok:false }. */
export function sendEmail(msg: EmailMessage, opts?: SendEmailOptions): Promise<SendEmailResult>
/** Estado de configuración (sin secretos). Sincrónico y barato. */
export function getEmailStatus(): EmailStatus
/** Límites del proveedor principal, o null si no hay proveedor. Los dominios lo usan para decidir adjuntos o enlaces. */
export function getEmailCapabilities(): ProviderCapabilities | null

/** Fábrica para pruebas e inyección. getEmailService() la usa con process.env, fetch global y setTimeout. */
export function createEmailService(deps: {
  config: EmailConfig                                 // de readEmailConfig(env)
  adapters?: { primary: EmailProviderAdapter | null; fallback?: EmailProviderAdapter | null } // si falta, se crean desde config
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number                               // para el jitter; en pruebas () => 0.5
  logger?: Pick<Console, 'info' | 'warn' | 'error'>
}): EmailService
export interface EmailService {
  send(msg: EmailMessage, opts?: SendEmailOptions): Promise<SendEmailResult>
  status(): EmailStatus
  capabilities(): ProviderCapabilities | null
}
export function getEmailService(): EmailService       // singleton perezoso (se crea en la 1.ª llamada)
export function resetEmailServiceForTests(): void
```

### 5.3 Adaptadores (`core/email/providers/*.ts`)

```ts
export interface NormalizedEmail {
  from: EmailAddress
  to: EmailAddress[]; cc: EmailAddress[]; bcc: EmailAddress[]
  replyTo?: EmailAddress
  subject: string
  html?: string
  text: string                                         // siempre presente
  attachments: Array<{ filename: string; content: Buffer; contentType?: string }>
  idempotencyKey?: string
  tags: Record<string, string>                         // incluye category
}

export interface EmailProviderAdapter {
  readonly name: EmailProviderName
  readonly capabilities: ProviderCapabilities
  /** Envía UNA vez. Ante cualquier fallo lanza EmailProviderError ya clasificado. */
  send(msg: NormalizedEmail, ctx: { signal: AbortSignal }): Promise<{ messageId?: string }>
}

export class EmailProviderError extends Error {
  constructor(
    readonly code: EmailErrorCode,
    readonly kind: EmailErrorKind,
    readonly detail?: string,         // saneado por el adaptador (≤ 200 caracteres, sin la API key)
    readonly providerStatus?: number,
    readonly retryAfterMs?: number,
  ) { super(code) }
}
```

Cada adaptador recibe su configuración y `fetch` en el constructor (`createBrevoAdapter({ apiKey, fetch })`) para poder probarlo con un `fetch` falso.

| Adaptador | Petición | Éxito | Clasificación de errores | `capabilities` (conservadoras) |
|---|---|---|---|---|
| **brevo** | `POST https://api.brevo.com/v3/smtp/email`. Cabeceras: `api-key`, `content-type: application/json`, `accept: application/json`. Body: `{ sender:{name,email}, to:[{email,name}], cc, bcc, replyTo:{email,name}, subject, htmlContent, textContent, attachment:[{name, content(base64)}], tags:["k:v",…] }` | 201 `{ messageId }` | 400: `PROVIDER_REJECTED`, o `SENDER_NOT_VERIFIED` si el cuerpo menciona *sender* (permanente o config). 401: `PROVIDER_AUTH` (también "unrecognised IP"). 402: `QUOTA_EXCEEDED`. 403: `PROVIDER_AUTH`. 429: `RATE_LIMITED` (con `Retry-After` o `x-sib-ratelimit-reset`). 5xx: `PROVIDER_UNAVAILABLE` | `{ maxRecipients: 50, maxAttachmentBytes: 10 MB, idempotency: false }` |
| **resend** | `POST https://api.resend.com/emails`. Cabeceras: `Authorization: Bearer`, `Idempotency-Key` (si hay `idempotencyKey`). Body: `{ from:"Nombre <e>", to:[e], cc, bcc, reply_to, subject, html, text, attachments:[{filename, content(base64)}], tags:[{name,value}] }` | 200 `{ id }` | 401: `PROVIDER_AUTH`. 403 o 422 que mencionen el dominio o "testing emails": `SENDER_NOT_VERIFIED`. Otros 400 o 422: `PROVIDER_REJECTED`. 409 (conflicto de idempotencia): `PROVIDER_REJECTED`. 429 con `daily_quota` o `monthly_quota` en el cuerpo: `QUOTA_EXCEEDED`; si no, `RATE_LIMITED`. 5xx: `PROVIDER_UNAVAILABLE` | `{ maxRecipients: 50, maxAttachmentBytes: 25 MB, idempotency: true }` |
| **mailjet** | `POST https://api.mailjet.com/v3.1/send` con autenticación Basic `MAILJET_API_KEY:MAILJET_SECRET_KEY`. Body: `{ Messages:[{ From:{Email,Name}, To:[{Email,Name}], Cc, Bcc, ReplyTo, Subject, TextPart, HTMLPart, Attachments:[{ContentType, Filename, Base64Content}], CustomID: idempotencyKey }] }` | 200 con `Messages[0].Status === 'success'` → `To[0].MessageUUID` | 401: `PROVIDER_AUTH`. 400 con `Messages[0].Errors` que mencionan el remitente: `SENDER_NOT_VERIFIED`; si no, `PROVIDER_REJECTED`. 429: `RATE_LIMITED`. 5xx: `PROVIDER_UNAVAILABLE` | `{ maxRecipients: 50, maxAttachmentBytes: 10 MB, idempotency: false }` |
| **smtp** | `nodemailer.createTransport({ host, port, secure: port===465, auth, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 })`, creado una vez y reutilizado | `info.messageId` | `EAUTH` o respuesta 535: `PROVIDER_AUTH`. `ETIMEDOUT`, `ECONNREFUSED` o `ESOCKET` al conectar: `SMTP_BLOCKED` (config) si `RENDER=true`; si no, `NETWORK`. `responseCode` 4xx: `PROVIDER_UNAVAILABLE`. 550, 551 o 553: `RECIPIENT_REJECTED`. Otros 5xx: `PROVIDER_REJECTED` | `{ maxRecipients: 50, maxAttachmentBytes: 18 MB, idempotency: false }` |
| **console** | Escribe en `console.info` una línea con `from`, `to` enmascarado, asunto, tamaños, tags y las primeras 500 letras del texto | `messageId: 'console-<uuid>'` | Nunca falla (salvo la validación) | `{ maxRecipients: 50, maxAttachmentBytes: 25 MB, idempotency: true }` |
| **file** | Escribe `<EMAIL_FILE_DIR>/<fecha>-<uuid>.html`, `.txt` y `.json` (metadatos y nombres de los adjuntos, no su contenido). Crea el directorio si no existe | `messageId: 'file-<uuid>'` | Error de disco: `UNKNOWN` | Igual que console |

Reglas comunes de los adaptadores HTTP:

- Usan `signal` del contexto, que combina el timeout con el `signal` del usuario.
- `AbortError` por timeout se convierte en `TIMEOUT`. `TypeError` de `fetch` se convierte en `NETWORK`.
- `detail` se arma con el status y como mucho 200 caracteres del cuerpo de error, **después de** quitar la API key y enmascarar los correos (`maskEmail`).
- Nunca se registra en el log el body enviado.

### 5.4 Validación (`validate.ts`)

Se aplica **antes** de llamar a cualquier adaptador. Si falla, el resultado es `ok:false` con `kind: 'permanent'` y no se reintenta.

| Campo | Regla | Código |
|---|---|---|
| `to`, `cc` y `bcc` | Al menos 1 en `to`. Cada dirección debe cumplir `isValidEmail`: `local@dominio.tld`, ≤ 254 caracteres, sin espacios, comas, `<`, `>` ni saltos de línea, con dominio de al menos 2 etiquetas. Se eliminan los duplicados sin distinguir mayúsculas. Para compatibilidad se acepta una cadena con comas (`'a@x.com, b@y.com'`), que se separa | `INVALID_RECIPIENT` |
| Total de destinatarios | ≤ `capabilities.maxRecipients` (50) | `TOO_MANY_RECIPIENTS` |
| `subject` | 1 a 200 caracteres tras `trim`. **Si contiene `\r` o `\n`, se rechaza** (inyección de cabeceras) | `INVALID_MESSAGE` |
| `html` y `text` | Al menos uno. Cada uno ≤ 1 MB | `INVALID_MESSAGE` |
| `attachments` | Como mucho 10. `filename` saneado. Suma ≤ `capabilities.maxAttachmentBytes` del proveedor que va a enviar. Si se usa el respaldo, se vuelve a validar contra sus límites | `ATTACHMENTS_TOO_LARGE` |
| `idempotencyKey` | Opcional, `^[A-Za-z0-9:_.-]{8,128}$` | `INVALID_MESSAGE` |
| `tags` | Como mucho 5. Clave y valor deben cumplir `^[A-Za-z0-9_-]{1,50}$`. El servicio añade `category` con los puntos convertidos en `_` | `INVALID_MESSAGE` |
| `from` | **No viene en el mensaje.** Sale siempre de la configuración (`EMAIL_FROM`). Los dominios no pueden cambiar el remitente | n/a |

### 5.5 Mensajes de error para el usuario (`errors.ts`)

`messageFor(code)` devuelve un texto fijo en español. Las rutas lo usan tal cual en `{ message, code }`.

| Código | `message` |
|---|---|
| `EMAIL_DISABLED` | "El envío de correo no está configurado en el servidor. Avisa al administrador." |
| `CONFIG_INVALID`, `PROVIDER_AUTH`, `SENDER_NOT_VERIFIED`, `SMTP_BLOCKED` | "El correo del servidor está mal configurado. Avisa al administrador." |
| `INVALID_RECIPIENT` | "Hay una dirección de correo no válida." |
| `TOO_MANY_RECIPIENTS` | "Demasiados destinatarios para un solo envío." |
| `ATTACHMENTS_TOO_LARGE` | "Los adjuntos superan el tamaño permitido." |
| `RECIPIENT_REJECTED` | "El proveedor rechazó la dirección de destino." |
| `PROVIDER_REJECTED`, `INVALID_MESSAGE` | "El proveedor de correo rechazó el mensaje." |
| `QUOTA_EXCEEDED` | "Se alcanzó el límite diario de correos gratuitos. Se podrá enviar de nuevo mañana." |
| `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `NETWORK`, `TIMEOUT`, `UNKNOWN` | "El servicio de correo no responde. Inténtalo de nuevo en unos minutos." |

---

## 6. Plantillas

### 6.1 Cómo se definen

```ts
// core/email/html.ts
export type SafeHtml = { readonly __html: string }           // marca: solo lo producen html`` y raw()
export function escapeHtml(s: unknown): string               // & < > " ' → entidades; null/undefined → ''
export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml
//   - string/number → escapeHtml
//   - SafeHtml → se inserta tal cual
//   - Array<SafeHtml|string> → cada elemento según lo anterior, unidos sin separador
//   - null/undefined/false → ''
export function raw(trustedHtml: string): SafeHtml           // SOLO para constantes del código, nunca datos
export function safeUrl(u: unknown): string | null          // solo http(s): absoluta, sin comillas ni espacios; si no → null
export function htmlToText(h: string): string               // quita etiquetas, <br>/<p>/<li> → saltos, decodifica entidades básicas
export function layout(p: { title: string; preheader?: string; body: SafeHtml; footer?: string }): string
//   documento completo: <!doctype html>, meta charset utf-8, tabla 600px, estilos en línea, pie con footer escapado

// core/email/templates.ts
export interface RenderedEmail { subject: string; html: string; text: string }
export function defineTemplate<P>(t: {
  id: EmailCategory
  subject: (p: P) => string                 // el servicio rechaza \r\n; la plantilla debe usar una sola línea
  html: (p: P) => SafeHtml                  // cuerpo; layout() se aplica por fuera
  text: (p: P) => string                    // versión texto OBLIGATORIA (no se deriva del HTML en plantillas)
  title?: (p: P) => string
}): (p: P) => RenderedEmail
```

Reglas:

1. **Todo dato variable pasa por `html```** y queda escapado. Está prohibido concatenar cadenas con datos para formar HTML. La única excepción es `raw()` con constantes literales.
2. Las URL (`<img src>`, `<a href>`) pasan por `safeUrl`. Si devuelve `null`, el elemento se omite.
3. Hay **versión de texto obligatoria** en cada plantilla. `htmlToText` solo es la red de seguridad del servicio cuando un llamador manda HTML sin texto.
4. Se usan emojis solo en el cuerpo, no en el asunto (filtros de spam).
5. **Pie común** (`footer`): "Enviado automáticamente por Ommex. No respondas a este correo si no hay un Responder a configurado." En la iteración 2, con la lista de destinatarios, se añade el texto de la Ley 1581 del plan previo (§9).

### 6.2 Plantillas de esta iteración

| Id | Dónde | Parámetros | Asunto |
|---|---|---|---|
| `system.test` | `core/email/templates.ts` | `{ provider: string; serverRole: 'principal' \| 'relay'; sentAtIso: string; note?: string }` | "Correo de prueba de Ommex" |
| `tracer.operation-report` (la usan también los envíos `tracer.operation-auto`) | `domains/trazabilidad/lib/email-templates/operation-report.ts` | `OperationEmailData` (el tipo actual de `email.ts`, sin cambios) más `{ attachmentLinks: Array<{ name: string; url: string }> }` | `Registro ${trackingCode} — ${operationType}${placa ? ' · ' + placa : ''}`, con los `\r\n` del dato cambiados por espacios **antes** de armarlo y recortado a 200 caracteres |

El HTML de `tracer.operation-report` **conserva la apariencia actual**: mismo orden, mismos colores y mismos bloques "Fotos generales", "Productos" y "Adjuntos". Cambios:

- Todo dato (comentarios, `stepName`, `productCode`, `descripcion`, `fileName`, `operationType`, `operatorName`, `vehiclePlate` y el texto de `routeItems`) va escapado (corrige B3).
- Las URL pasan por `safeUrl`.
- La versión de texto incluye inicio, fin, totales y la lista de enlaces de los adjuntos.

### 6.3 Adjuntos del Tracer según el proveedor (corrige B10)

`collectAttachments` pasa a recibir el presupuesto `getEmailCapabilities()?.maxAttachmentBytes ?? 10 MB` y funciona así:

1. Descarga los archivos en orden con `safeFetch`, como hoy, con un tope de 10 MB por archivo.
2. Si el archivo cabe en el presupuesto restante, lo adjunta.
3. Si no cabe, o la descarga falla, o pasa de 10 MB, lo pone en `attachmentLinks` como **enlace** con la nota "(archivo grande: descárgalo desde el enlace)".
4. Para todas las descargas juntas hay un presupuesto de 20 s (`AbortSignal.timeout`). Lo que no alcance a descargarse se manda como enlace.

---

## 7. Variables de entorno

Se definen **iguales en los dos servicios de Render**. Aquí solo van los nombres y ejemplos sin secretos.

| Variable | Obligatoria | Ejemplo / por defecto | Uso |
|---|---|---|---|
| `EMAIL_PROVIDER` | Recomendada | `brevo` (otros valores: `resend`, `mailjet`, `smtp`, `console`, `file`, `disabled`). Si falta, se elige automáticamente (abajo) | Proveedor principal |
| `EMAIL_FROM` | **Sí** con `brevo` o `mailjet`. Con `resend` o `smtp`, opcional (hay compatibilidad) | `Ommex Notificaciones <tu-buzon-verificado@ejemplo.com>` | Remitente. Debe estar **verificado** en el proveedor |
| `EMAIL_REPLY_TO` | No | `soporte@ejemplo.com` | Responder a |
| `EMAIL_FALLBACK_PROVIDER` | No (apagado) | `mailjet` (escenario A) o `resend` (escenario B) | Respaldo ante errores reintentables |
| `EMAIL_FALLBACK_FROM` | No | Igual que `EMAIL_FROM` | Solo si el respaldo exige otro remitente (por ejemplo, Resend con dominio) |
| `EMAIL_TIMEOUT_MS` | No | `15000` (rango de 3000 a 60000) | Timeout por intento |
| `EMAIL_MAX_ATTEMPTS` | No | `3` (rango de 1 a 5) | Intentos por proveedor |
| `EMAIL_REDIRECT_TO` | No | `qa@ejemplo.com` | **Modo prueba:** todo correo va solo a esta dirección y el asunto lleva el prefijo `[PRUEBA]`. Los destinatarios originales, enmascarados, se añaden al final del texto |
| `EMAIL_FILE_DIR` | No | `./tmp/emails` | Carpeta del adaptador `file` |
| `BREVO_API_KEY` | Sí con `brevo` | (secreto) | Clave de API v3 de Brevo |
| `MAILJET_API_KEY`, `MAILJET_SECRET_KEY` | Sí con `mailjet` | (secretos) | Autenticación Basic |
| `RESEND_API_KEY` | Sí con `resend` | (secreto; ya existe en Render) | |
| `RESEND_FROM` | Compatibilidad | (ya existe) | Se usa si `EMAIL_FROM` falta y el proveedor es `resend` (aviso `LEGACY_FROM_VARIABLE`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Sí con `smtp` | `smtp.gmail.com`, `587`, `tu-cuenta@gmail.com`, (contraseña de aplicación) | **Solo en local** (Render Free bloquea SMTP) |
| `APP_PUBLIC_URL` | (ya existe) | | URL de Klock. **No** se usa en el correo del Tracer |
| `TRACER_PUBLIC_URL` | No | `https://ommex-tracer.vercel.app` | Reservada para el enlace "Ver registro" (iteración 2) |

**Selección automática** (`readEmailConfig`, función pura y probada):

1. Si `EMAIL_PROVIDER` está definida, manda. Con un valor desconocido se registra el issue `INVALID_VALUE` y `configured: false`. Si faltan las credenciales del proveedor elegido, se registra `MISSING_VAR` con el nombre de la variable.
2. Si no, se toma la primera que esté completa: `BREVO_API_KEY` → `brevo`; `RESEND_API_KEY` → `resend` (**compatibilidad con lo que hay hoy en Render**); `MAILJET_API_KEY` y `MAILJET_SECRET_KEY` → `mailjet`; `SMTP_HOST`, `SMTP_USER` y `SMTP_PASS` → `smtp`.
3. Si no hay ninguna: con `NODE_ENV !== 'production'` se usa `console`; en producción, `null` (`EMAIL_DISABLED`, issue `NO_PROVIDER`).
4. El remitente se busca en este orden:
   - `brevo` y `mailjet`: solo `EMAIL_FROM`. Sin ella hay un issue `FROM_MISSING` y `configured: false`. **No** se hereda `RESEND_FROM`, porque casi seguro no está verificado en Brevo.
   - `resend`: `EMAIL_FROM`, y si falta, `RESEND_FROM`.
   - `smtp`: `EMAIL_FROM`, luego `SMTP_FROM` y luego `SMTP_USER`.
   - `console` y `file`: `EMAIL_FROM`, o si falta, `Ommex (local) <no-reply@localhost>`.
   - **Nunca hay un `onboarding@resend.dev` implícito** (B7).
5. Avisos: `RESEND_SANDBOX_FROM` si el dominio del remitente es `resend.dev`; `FREE_MAIL_SENDER` si es gmail.com, googlemail.com, hotmail.com, outlook.com, live.com o yahoo.* y el proveedor no es `smtp`; `SMTP_ON_RENDER`; `TEST_PROVIDER_IN_PRODUCTION`; `REDIRECT_ACTIVE`.
6. La configuración se lee **una vez** (singleton) al primer uso. Cambiar variables en Render reinicia el servicio, así que no hace falta recargarla en caliente.
7. Al arrancar, `initTrazabilidad()` registra **una línea** con el resumen: `[email] proveedor=brevo respaldo=none remitente=***@gmail.com modo=live avisos=FREE_MAIL_SENDER`, sin secretos.

`.env.example`: `backend-dev` reemplaza la sección `# ── Email ──` por un bloque con todas las variables de esta tabla, valores vacíos o los ejemplos de arriba, un comentario de una línea por variable y una nota fija: "Render Free bloquea SMTP: en producción usa brevo, mailjet o resend (API HTTP)". En local: `EMAIL_PROVIDER=console`.

---

## 8. Política de reintentos, respaldo e idempotencia

### 8.1 Reintentos en el mismo proceso (síncronos y cortos)

Los reintentos duraderos, que sobreviven a reinicios, llegan con `email_outbox` (ADR 0002). Aquí solo se cubren fallos transitorios de segundos:

```
para intento = 1..maxAttempts (por defecto 3), mientras no venza deadlineMs (45 s):
  enviar con timeout = timeoutMs (15 s)
  éxito → fin ok
  error kind=config|permanent → fin (sin reintento, sin respaldo)
  error code=QUOTA_EXCEEDED → salir del bucle (no reintentar hoy) → respaldo
  error code=TIMEOUT y el adaptador NO tiene idempotency → salir del bucle sin reintentar
        (pudo haberse enviado; reintentar duplicaría). Respaldo NO se usa por la misma razón.
  error code=UNKNOWN → salir del bucle sin reintentar (bug o fallo raro: mejor no duplicar)
  error kind=retryable → esperar delay(intento) y repetir
delay(n) = base[n] × (0,8 + 0,4 × random()), base = [1000, 4000, 10000, 20000] ms
          si retryAfterMs: delay = max(delay, retryAfterMs); si retryAfterMs > 10 000 → salir del bucle
          si delay excede el deadline restante → salir del bucle
```

### 8.2 Respaldo (`EMAIL_FALLBACK_PROVIDER`)

- Se usa solo si `allowFallback !== false`, el respaldo está configurado y el principal terminó con `kind: 'retryable'`, salvo `TIMEOUT` en un proveedor sin idempotencia y salvo `UNKNOWN`.
- Hace hasta 2 intentos con la misma política y la **misma `idempotencyKey`**. Antes se vuelven a validar los adjuntos contra los límites del respaldo.
- El resultado indica `fallbackUsed: true` y `provider` con el nombre del proveedor que envió.

### 8.3 Idempotencia

- **Proveedor:** solo Resend admite `Idempotency-Key` (24 h). Brevo y Mailjet **no**, así que con ellos la entrega es "como mucho una vez por proceso y clave", y pasa a "al menos una vez" si hay timeouts ambiguos o dos servidores.
- **Servicio (en memoria, por proceso):** se guarda un mapa `idempotencyKey → { promise | result, expiresAt }` con TTL de 10 minutos y como mucho 500 entradas (se descartan las más antiguas).
  - Si llega la misma clave **mientras el envío está en curso**, se devuelve la **misma promesa**.
  - Si llega **después de un éxito**, se devuelve el resultado guardado con `deduped: true`.
  - Los fallos **no** se guardan, para que el reintento sea posible.
  - No sirve entre los dos servidores ni tras un reinicio; eso lo resuelve el outbox después.
- **Claves que usa el Tracer:**
  - Automático: `auto:<trackingCode>:<completedAt ISO sin ':'>`.
  - Manual: `manual:<trackingCode>:<sha1(destinatarios ordenados).slice(0,12)>:<Math.floor(Date.now()/120000)>`, que es una ventana de 2 minutos. Así los reintentos de `apiRequest` del front (timeout de 20 s y 2 reintentos) que llegan al **mismo** servidor no duplican (mitiga B2 en parte).

### 8.4 Presupuestos de tiempo por llamador

| Llamador | `maxAttempts` | `timeoutMs` | `deadlineMs` | Motivo |
|---|---|---|---|---|
| Envío manual (`POST /operations/:tc/send-email`) | 2 | 8.000 | 14.000 | El front corta a los 20 s. Hay que responder antes para que no reintente (B2) |
| Envío automático (al completar, en segundo plano) | 3 | 15.000 | 45.000 | No bloquea la respuesta |
| Endpoint de prueba | 1 | 15.000 | 15.000 | Diagnóstico: se quiere ver el primer error tal cual |

### 8.5 Logs

Hay una línea por resultado final, y ninguna con HTML, adjuntos ni claves:

```
[email] ok    cat=tracer.operation-auto prov=brevo to=c***@cliente.com,+1 att=1 ms=640 id=<messageId> fb=0
[email] fail  cat=tracer.operation-report prov=brevo code=QUOTA_EXCEEDED kind=retryable att=1 ms=210 detail="402 ..."
```

`maskEmail('compras@cliente.com')` devuelve `c***@cliente.com`.

---

## 9. Endpoint de prueba (y de estado)

Se montan en `routes/admin-email.ts`, dentro del `adminRouter` existente. **Permisos:** `requireAdmin`, es decir, un JWT root real de turnos o academia, o la cabecera `X-Admin-Token` igual a `ADMIN_TOKEN`. **No requieren sesión de empresa.** Existen en los dos servidores (el relay **no** los reenvía al principal): así se comprueba que cada servidor tiene las variables. Los handlers son funciones puras (`handleEmailStatus(svc)`, `handleEmailTest(body, svc, limiter, env)`) para poder probarlos sin supertest, que el repo no usa.

### 9.1 `GET /trazabilidad/api/admin/email/status`

- **Respuesta 200:** `EmailStatus` (§5.1).
- **Cabecera:** `Cache-Control: no-store`.

```json
{ "configured": true, "mode": "live", "provider": "brevo", "fallback": null,
  "from": "Ommex Notificaciones <notificaciones.ejemplo@gmail.com>", "fromDomain": "gmail.com",
  "capabilities": { "maxRecipients": 50, "maxAttachmentBytes": 10485760, "idempotency": false },
  "issues": [], "warnings": [{ "code": "FREE_MAIL_SENDER", "message": "El remitente es de un correo gratuito: los correos pueden llegar a spam. Autentica un dominio para mejorar la entrega." }] }
```

### 9.2 `POST /trazabilidad/api/admin/email/test`

- **Request:** `{ to: string; note?: string }`. `to` es **una** dirección válida. `note` es texto plano de hasta 200 caracteres.

```json
{ "to": "tu-correo@ejemplo.com", "note": "Prueba desde el servidor de respaldo" }
```

- **Proceso:**
  1. Valida el body.
  2. Comprueba el límite de 5 pruebas cada 10 minutos por servidor, en memoria.
  3. Renderiza `system.test` con `provider`, `serverRole` (`WHATSAPP_ROLE === 'relay' ? 'relay' : 'principal'`), la fecha en zona `America/Bogota` y la nota.
  4. Llama `sendEmail(..., { maxAttempts: 1, allowFallback: false })`.
- **Respuesta 200:**

```json
{ "ok": true, "provider": "brevo", "messageId": "<202612071502.123@smtp-relay.mailin.fr>", "attempts": 1, "durationMs": 612, "serverRole": "principal" }
```

- **Errores:** el body siempre es `{ ok: false, message, code, kind, provider, detail? }`. `detail` (saneado) se incluye **solo aquí**, porque el endpoint es de root.

| HTTP | `code` | Cuándo |
|---|---|---|
| 400 | `INVALID_RECIPIENT` / `INVALID_MESSAGE` | `to` falta o no es válido, o `note` pasa de 200 caracteres |
| 429 | `TEST_RATE_LIMITED` | Más de 5 pruebas en 10 minutos en ese servidor. Mensaje: "Demasiadas pruebas seguidas; espera unos minutos." |
| 503 | `EMAIL_DISABLED`, `CONFIG_INVALID` | Sin proveedor o faltan variables. El mensaje nombra las **variables** que faltan (no sus valores) |
| 502 | `PROVIDER_AUTH`, `SENDER_NOT_VERIFIED`, `SMTP_BLOCKED` | Configuración rechazada por el proveedor. `detail` ayuda, por ejemplo: "401 unrecognised IP address" |
| 502 | `RECIPIENT_REJECTED`, `PROVIDER_REJECTED` | |
| 503 | `QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `NETWORK`, `TIMEOUT`, `UNKNOWN` | Se puede reintentar más tarde |

- **Idempotencia:** no aplica, porque cada llamada es una prueba nueva y la protección es el límite de ritmo.
- **CORS:** `X-Admin-Token` no está en `allowedHeaders`, así que con token se llama desde `curl` o un script. Desde el panel root (navegador) se usa el JWT root en `Authorization`, que sí está permitido. **No hace falta UI en esta iteración.**

Ejemplo de uso (sin secretos reales):

```bash
curl -sS -X POST https://<servidor>.onrender.com/trazabilidad/api/admin/email/test \
  -H "X-Admin-Token: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"to":"tu-correo@ejemplo.com"}'
```

---

## 10. Migración de los usos actuales

### 10.1 `domains/trazabilidad/lib/email.ts` (fachada)

```ts
export type OperationEmailData = /* sin cambios */
export async function sendOperationEmail(
  to: string,                              // igual que hoy: lista separada por comas
  op: OperationEmailData,
  ctx: { trigger: 'manual' | 'auto' },
): Promise<SendEmailResult>               // ANTES: Promise<boolean> que podía rechazar
```

- Todo el cuerpo va dentro de `try/catch`. Una excepción de render o de descarga se convierte en `{ ok:false, error:{ code:'UNKNOWN', kind:'retryable', message } }`. **Nunca rechaza.**
- Construye el mensaje con la plantilla `tracer.operation-report`, los adjuntos ajustados a `capabilities` (§6.3), `category` (`tracer.operation-report` u `tracer.operation-auto`), `idempotencyKey` (§8.3) y `tags: { company: <companyId sin datos personales> }` si se pasa. Llama `sendEmail` con los presupuestos de la §8.4.
- **Se eliminan** `createTransporter`, `sendWithResend` y el remitente por defecto. Pasan a los adaptadores.

### 10.2 `routes/operations.ts`: solo dos cambios

1. **Envío automático (l. ~1528), corrige B1:**

   ```ts
   void sendOperationEmail(settings.emailTo as string, opForEmail, { trigger: 'auto' })
     .then((r) => { if (!r.ok) console.warn('[operations] correo automático no enviado:', r.error.code) })
     .catch((err) => console.error('[operations] correo automático: error inesperado', err))
   ```

   El `.catch` es defensivo, porque la fachada ya no rechaza. No se cambian las condiciones del disparo: el reenvío al volver a completar (B9) queda para el outbox.
2. **Envío manual (l. ~2160).** Se mantiene la forma de respuesta de éxito y se corrigen B5 y B6:

   | Resultado | HTTP | Body |
   |---|---|---|
   | `ok: true` | 200 | `{ message: 'Registro enviado por correo a X.', to }`, igual que hoy |
   | `EMAIL_DISABLED`, `CONFIG_INVALID` | 503 | `{ message: messageFor(code), code }` |
   | `PROVIDER_AUTH`, `SENDER_NOT_VERIFIED`, `SMTP_BLOCKED` | 503 | Igual |
   | `INVALID_RECIPIENT`, `TOO_MANY_RECIPIENTS` | 400 | Igual |
   | Otros `permanent` | 502 | Igual |
   | `retryable` (incluido `QUOTA_EXCEEDED`) | 503 | Igual |

   El `catch` final responde 500 con `'No se pudo enviar el correo.'` y **nunca** con `err.message`. `logActivity('correo_enviado')` solo se registra si `ok: true`. El front actual muestra `message`, así que no requiere cambios.

### 10.3 Lo que no se toca

- `settings.ts` (`emailTo` y `PUT /settings/email`).
- `features.ts` (`sendEmail`).
- El panel root de turnos.
- Los frontends.
- `render.yaml`. Es opcional que `backend-dev` añada las claves nuevas con `sync: false` para documentarlas, sin valores.

### 10.4 Defensa en profundidad (opcional y recomendada)

Registrar en `server.ts` un `process.on('unhandledRejection', (e) => console.error('[proceso] promesa rechazada sin manejar', e))` evitaría que **cualquier** `void` futuro sin `catch` tumbe el proceso. Cambia la semántica global de errores, así que se deja como **decisión aparte**: no es obligatoria para esta iteración.

---

## 11. Plan de trabajo

### 11.1 Carril `backend-dev` (todo el trabajo de esta iteración)

| # | Tarea | Entrega |
|---|---|---|
| 1 | `core/email/types.ts`, `errors.ts`, `address.ts`, `html.ts`, `validate.ts` y `config.ts`, con pruebas | Funciones puras probadas |
| 2 | Adaptadores `console`, `file`, `brevo`, `resend`, `mailjet` y `smtp` (con `fetch` o transporte inyectables), con pruebas | Clasificación de errores probada |
| 3 | `retry.ts` y `service.ts` (validación, redirección, dedupe, reintentos, respaldo, logs y "nunca rechaza"), con pruebas | `sendEmail` y `getEmailStatus` |
| 4 | Plantilla `system.test` y migración de `tracer.operation-report` con `html```, versión de texto y adjuntos por capacidad | `lib/email-templates/operation-report.ts` |
| 5 | Fachada `trazabilidad/lib/email.ts` y los 2 cambios en `operations.ts` (§10) | B1, B3, B5, B6, B7 y B10 corregidos |
| 6 | `routes/admin-email.ts` (status y test) montado en `adminRouter`, con handlers puros y pruebas | Endpoint de prueba |
| 7 | `.env.example` (§7), una fila en `backend/README.md` y la línea de arranque `[email] proveedor=…` | Documentación de configuración |
| 8 | `npx tsc --noEmit -p .` y `npm test` en verde | |

**Carril `fullstack-ui`:** no tiene trabajo obligatorio en esta iteración. Los mensajes nuevos llegan en el `message` que el front ya muestra. La UI del plan previo (selector, historial, "Probar" en Configuración) sigue pendiente y depende del outbox.

### 11.2 Pruebas que debe escribir `backend-dev` (`node:test`, sin red)

- **address y validate:**
  - Parsea `Nombre <a@b.com>`, separa cadenas con coma y elimina duplicados.
  - Rechaza `a@b`, `a b@c.com`, `x@y.com\r\nBcc: z@w.com` y un asunto con `\n`.
  - Respeta los límites de destinatarios, adjuntos y tags.
  - `maskEmail`.
- **html:**
  - `html``<p>${'<script>'}</p>``` escapa.
  - `raw` no escapa.
  - Un arreglo de `SafeHtml` se concatena.
  - `safeUrl('javascript:alert(1)') === null`.
  - `htmlToText` conserva los saltos de línea.
- **config** (con una matriz de `env`):
  - Selección explícita y automática, y el orden de prioridad.
  - Compatibilidad: solo `RESEND_API_KEY` y `RESEND_FROM` dan `resend` con el aviso `LEGACY_FROM_VARIABLE`.
  - `brevo` sin `EMAIL_FROM` da `FROM_MISSING` y `configured: false`.
  - En producción sin nada da `disabled`; en desarrollo, `console`.
  - Los avisos `RESEND_SANDBOX_FROM`, `FREE_MAIL_SENDER`, `SMTP_ON_RENDER` y `REDIRECT_ACTIVE`.
  - Ningún secreto aparece en `status()` (se busca el valor de la clave en `JSON.stringify(status)`).
- **Adaptadores** (con `fetch` falso):
  - URL, cabeceras (`api-key`, `Authorization`, `Idempotency-Key` solo en Resend) y forma exacta del body.
  - Adjuntos en base64.
  - Cada status (201/200, 400, 401, 402, 403, 409, 422, 429 con y sin `Retry-After`, 500 y 503) se mapea a su código y tipo.
  - `TypeError` da `NETWORK` y el abort da `TIMEOUT`.
  - `detail` no contiene la clave y enmascara los correos.
- **smtp** (con transporte falso): `EAUTH`, `ETIMEDOUT` con `RENDER=true` (da `SMTP_BLOCKED`), 450, 550 y 554.
- **service** (con `sleep`, `now` y `random` falsos):
  - Un éxito al primer intento.
  - Dos 503 y luego un éxito da 3 intentos, con esperas de unos 1 s y 4 s.
  - `permanent` o `config` no se reintentan.
  - `Retry-After` de 30 s sale del bucle.
  - `QUOTA_EXCEEDED` usa el respaldo; `PROVIDER_AUTH` no lo usa.
  - `TIMEOUT` en Brevo no reintenta y en Resend sí.
  - Se respeta el `deadline`.
  - Un adaptador que lanza un `Error` cualquiera da `ok:false` con `UNKNOWN` y **la promesa no rechaza**.
  - Dedupe: dos llamadas simultáneas con la misma clave hacen 1 envío; después de un éxito se devuelve `deduped: true`; después de un fallo se vuelve a enviar.
  - `EMAIL_REDIRECT_TO` reemplaza los destinatarios y añade el prefijo al asunto.
  - En `disabled` devuelve `EMAIL_DISABLED` sin llamar a ningún adaptador.
- **operation-report:**
  - Un comentario `<img src=x onerror=…>` sale escapado.
  - La versión de texto contiene el código y el operador.
  - Los adjuntos que superan el presupuesto salen como enlaces.
  - El asunto no contiene `\n` aunque la placa lo traiga.
- **admin-email (handlers):**
  - Status 200.
  - Test 200 con el adaptador `console`.
  - Un `to` inválido da 400.
  - La sexta prueba da 429.
  - `EMAIL_DISABLED` da 503.
  - `PROVIDER_AUTH` da 502 con `detail` y sin secretos.
- **Fachada del Tracer:** `sendOperationEmail` con un render que lanza una excepción devuelve `ok:false` y no rechaza (prueba de regresión de B1).

### 11.3 Criterios de aceptación

| Id | Criterio |
|---|---|
| CA-1 | `npx tsc --noEmit -p .` y `npm test` pasan |
| CA-2 | Ningún archivo fuera de `core/email/providers/` conoce las URL ni los formatos de Brevo, Resend o Mailjet. `operations.ts` solo importa la fachada del Tracer |
| CA-3 | `sendEmail` y `sendOperationEmail` **nunca rechazan**. Hay una prueba de regresión de B1 |
| CA-4 | Con `EMAIL_PROVIDER=console` (o sin variables en desarrollo), el envío manual responde 200 y el correo aparece en la consola. Con `file` aparecen los `.html` y `.txt` |
| CA-5 | Con Brevo configurado en un servidor de Render, `POST /admin/email/test` responde 200 y el correo llega. Se repite en el **otro** servidor |
| CA-6 | Sin variables de Brevo, el despliegue se comporta como hoy (Resend si existe `RESEND_API_KEY`), salvo que ya no hay remitente `onboarding@resend.dev` implícito |
| CA-7 | Ninguna respuesta HTTP fuera de `/admin/email/*` incluye texto del proveedor. Ningún log ni respuesta incluye API keys |
| CA-8 | Los datos del registro con HTML llegan escapados al correo (B3) |
| CA-9 | `.env.example` documenta todas las variables de la §7 sin valores secretos |
| CA-10 | **Prueba manual del usuario:** el correo de prueba llega a una bandeja de Gmail **y** a una de Outlook o Hotmail. Si cae en spam, se anota y se plantea el escenario B |

### 11.4 Fuera de esta iteración

Del plan previo y de este, queda para después:

- Cola `email_outbox` con lease, reintentos duraderos, estado del trabajo y respuesta 202 ([ADR 0002](adr/0002-cola-correo-outbox-mongo.md)). Con Brevo, el outbox debe asumir entrega "al menos una vez", porque el proveedor no tiene idempotencia.
- Cupos diarios por empresa y global en Mongo (`email_quota`). Hoy el único tope es el del proveedor (`QUOTA_EXCEEDED`).
- Lista de destinatarios con nombre `emailRecipients` y rol en `PUT /settings/email` (B8, [ADR 0003](adr/0003-destinatarios-lista-permitida.md)).
- Toda la UI nueva del Tracer (selector, historial, "Probar" en Configuración, estado del servidor).
- B2 completo (dedupe entre servidores), B4 (URL de fotos renovadas) y B9 (reenvío al volver a completar).
- Correos de turnos y academia (recuperación de contraseña, bienvenida, invitaciones): las categorías quedan reservadas.
- Webhooks de entrega o rebote, seguimiento de aperturas y plantillas por empresa.
- `unhandledRejection` global (§10.4).

---

## 12. Riesgos

| Id | Riesgo | Mitigación |
|---|---|---|
| R1 | Correos en spam por el remitente de Gmail sin alineación DMARC (escenario A) | Buzón dedicado, versión de texto, CA-10 con Gmail y Outlook. Si falla, escenario B (dominio): solo cambian las variables |
| R2 | Brevo bloquea las llamadas desde IP desconocidas (las de Render cambian) y responde 401 | Desactivar la restricción de IP autorizadas en la seguridad de la cuenta de Brevo. El adaptador lo clasifica como `PROVIDER_AUTH` con `detail` visible en el endpoint de prueba |
| R3 | Cupo gratuito agotado (300 al día) | `QUOTA_EXCEEDED` con un mensaje claro y respaldo opcional a Mailjet (unos 500 al día en total). Cupos propios con el outbox |
| R4 | Cambios en las condiciones del plan gratuito, como la marca en el pie o la suspensión de cuentas inactivas | Los adaptadores son intercambiables por variables. La tabla de la §2 lleva sus URL para revisarla cada año |
| R5 | Duplicados por timeouts ambiguos o por los dos servidores (Brevo sin idempotencia) | No se reintenta un `TIMEOUT` en proveedores sin idempotencia. Dedupe en memoria por clave. El outbox lo resolverá entre servidores |
| R6 | Memoria por los adjuntos en base64 (512 MB en Render Free) | Tope de 10 MB por correo con Brevo y Mailjet. Lo que pase va como enlace |
| R7 | Datos personales enviados a un tercero (Ley 1581): correos, nombres, placas y fotos | Brevo y Mailjet procesan en la UE, Resend en EE. UU. Hay que declarar el encargado en la política de datos y aceptar su DPA. Los logs enmascaran los correos y no se guarda el cuerpo. **No se envían datos biométricos** (turnos y biometría quedan fuera) |
| R8 | Fuga de secretos | Las claves solo se leen en `config.ts`. Hay una prueba de que `status()` no las contiene, y `detail` se sanea |

---

## 13. Lo que el usuario debe crear y configurar (sin compartir secretos en el chat)

**Escenario A (sin dominio, recomendado hoy):**

1. Crear o elegir un **buzón dedicado** para notificaciones (por ejemplo, una cuenta de Gmail de la empresa).
2. Crear una cuenta **Brevo Free**:
   - En *Senders*, agregar ese buzón y confirmar el enlace que llega.
   - En *SMTP & API*, crear una **clave de API v3**.
   - En la seguridad de la cuenta, **desactivar el bloqueo por IP autorizadas**.
   - Completar la activación de la parte transaccional si la cuenta la pide.
3. En **los dos** servicios de Render (Environment), configurar:
   - `EMAIL_PROVIDER=brevo`
   - `BREVO_API_KEY` (secreto)
   - `EMAIL_FROM=Ommex Notificaciones <buzón verificado>`
   - Opcional: `EMAIL_REPLY_TO`
   - Tener definido `ADMIN_TOKEN` (o usar el login root) para la prueba.

   Las variables `RESEND_*` y `SMTP_*` pueden quedarse: con `EMAIL_PROVIDER` explícito no se usan.
4. Respaldo opcional: crear una cuenta **Mailjet Free**, verificar el mismo buzón como remitente y definir `EMAIL_FALLBACK_PROVIDER=mailjet`, `MAILJET_API_KEY` y `MAILJET_SECRET_KEY`.
5. Llamar al endpoint de prueba en los dos servidores hacia Gmail y Outlook (CA-5 y CA-10).

**Escenario B (si existe un dominio):**

1. En Brevo, *Domains*, autenticar el dominio (o un subdominio de envío) con los registros DKIM y DMARC que da Brevo.
2. Definir `EMAIL_FROM=…@<dominio>`.
3. Opcional: verificar el mismo dominio en Resend (la `RESEND_API_KEY` ya existe) y definir `EMAIL_FALLBACK_PROVIDER=resend`.

**En local:** no hace falta nada (`console`). Para una prueba real, usar Gmail SMTP con una contraseña de aplicación (`EMAIL_PROVIDER=smtp`).
