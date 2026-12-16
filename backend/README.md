# Ommex backend unificado

API de Ommex en un solo proceso Express 5 (Node 22, TypeScript ESM, MongoDB driver 6). Agrupa tres dominios que comparten un único pool de MongoDB (`src/core/mongo.ts`):

| Prefijo | Dominio | Cliente principal |
|---|---|---|
| `/turnos/api/...` | Turnos, asistencia, recargos, root (proveedor de identidad: emite el JWT) | Klock (`Asignacion-register`) |
| `/trazabilidad/api/...` | Operaciones con fotos, recepción contra Excel, WhatsApp | Tracer (`micro-ommex_traser`), embebido en Klock |
| `/academia/api/...` | Horarios: clases, grupos, asistencia académica | Horarios (`academia-product`), embebido en Klock |
| `/health`, `/health/db` | Salud (`apiLevel` para el failover de los frontends) | Render y monitores |

Swagger de turnos: `/turnos/api-docs`.

## Estructura

```
src/
  app.ts            Express: CORS, helmet, trust proxy, salud y montaje de dominios
  server.ts         Arranque (escucha aunque Mongo no esté disponible)
  core/             config (secretos), jwt (aud por dominio), mongo, errores, límites de body, rate limit, sanitizado
  whatsapp/         Gestor único de Baileys + lease en Mongo
  domains/
    turnos/         routes, lib (hours.ts y festivos.ts para recargos), jobs, middleware
    trazabilidad/   routes, lib (sesiones, almacenamiento de fotos), middleware (token, tenant, admin)
    academia/       routes, lib, middleware
```

## Cómo correrlo

```bash
cd backend
cp .env.example .env   # rellenar MONGODB_URI como mínimo
npm ci
npm run dev            # tsx watch, puerto 4000
```

Verificación (la misma que corre CI en `.github/workflows/ci.yml`):

```bash
npm run typecheck && npm test && npm run build
```

`npm start` ejecuta `dist/server.js` (lo que usa el Dockerfile).

## Variables de entorno

`.env.example` tiene la lista completa con comentarios. Nunca se versionan los valores reales.

| Variable | Obligatoria | Uso |
|---|---|---|
| `MONGODB_URI` | Sí | Clúster Atlas único. `MONGODB_DB_TURNOS`, `MONGODB_DB_TRAZABILIDAD` y `MONGODB_DB_ACADEMIA` son los nombres de las bases |
| `JWT_SECRET` | **Sí en producción** | Firma de los JWT de turnos y academia. Con `NODE_ENV=production` y sin esta variable el servidor **no arranca**. También sirve para derivar la clave interna entre servicios y la firma de los enlaces públicos |
| `AUTH_TOKEN_SECRET` | Recomendada | Firma de las sesiones de trazabilidad. Sin ella se genera un secreto aleatorio por proceso y las sesiones se pierden al reiniciar |
| `ROOT_USERNAME` / `ROOT_PASSWORD` | Para usar root | Sin `ROOT_PASSWORD` el login root responde 503 `ROOT_DISABLED`. El código ya no trae contraseña por defecto |
| `QR_SECRET` | Opcional | QR firmados de academia (si falta se usa `JWT_SECRET`) |
| `ADMIN_TOKEN` | Opcional | Permite llamar a `/trazabilidad/api/admin/*` desde un cron con la cabecera `X-Admin-Token` |
| `TRAZABILIDAD_LEGACY_SESSION` | Opcional (default `true`) | `true` mantiene el login antiguo de Tracer (`POST /trazabilidad/api/auth/session`). Pasarla a `false` es el paso 2 (ver `docs/PASO-2-seguridad.md`) |
| `TRAZABILIDAD_SESSION_MAX_AGE_HOURS` | Opcional (default 168) | Antigüedad máxima de una sesión de trazabilidad |
| `LOGIN_RATE_LIMIT` | Opcional (default 20) | Intentos fallidos de login por IP cada 15 minutos |
| `TRUST_PROXY_HOPS` | Opcional (default 1) | Saltos de proxy de confianza, para que `req.ip` sea la IP del cliente |
| `ENABLE_WHATSAPP_TURNOS`, `ENABLE_WHATSAPP_WEB` | Opcional | Activan Baileys en cada dominio |
| `GITHUB_*` / `R2_*` / `GAS_WEBHOOK_URL` | Para fotos | Almacenamiento de fotos de trazabilidad |
| `EMAIL_*`, `BREVO_API_KEY`, `MAILJET_*`, `RESEND_*`, `SMTP_*` | Para correo | Ver la sección **Correo** |

## Correo

Servicio común en `src/core/email/` (`sendEmail` nunca rechaza y devuelve `{ ok }` con el error clasificado). Diseño: `docs/arquitectura/2026-12-07-correo-gratuito.md` y ADR 0004. Hoy lo usa el Tracer (informe del registro al completarlo y envío manual). Las variables están comentadas en `.env.example`.

**Configurar Brevo en Render (gratis, sin dominio propio).** Hacerlo en **los dos** servicios de Render:

1. En Brevo (plan Free): *Senders*, agrega y confirma un buzón dedicado; en *SMTP & API* crea una clave de API v3; en la seguridad de la cuenta desactiva el bloqueo por IP autorizadas (Render no tiene IP fija).
2. En Render, *Environment*: `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY` (secreto), `EMAIL_FROM=Klock <buzon-verificado@ejemplo.com>` (el nombre antes de `<` es el que ve quien recibe el correo) y, opcional, `EMAIL_REPLY_TO`. Respaldo opcional: `EMAIL_FALLBACK_PROVIDER=mailjet`, `MAILJET_API_KEY`, `MAILJET_SECRET_KEY`.
3. Sin `EMAIL_PROVIDER` ni claves nuevas, el comportamiento no cambia: si existe `RESEND_API_KEY` se sigue usando Resend (el remitente sale de `EMAIL_FROM` o `RESEND_FROM`; ya no hay `onboarding@resend.dev` implícito).

**Probar en local sin enviar nada.** Sin variables de correo y fuera de producción se usa `console`: el correo se imprime en la consola (destinatarios enmascarados). Con `EMAIL_PROVIDER=file` se guardan `.html`, `.txt` y `.json` en `EMAIL_FILE_DIR` (por defecto `./tmp/emails`). `EMAIL_REDIRECT_TO=qa@ejemplo.com` desvía todo envío real a esa dirección con el prefijo `[PRUEBA]`.

**Endpoint de prueba** (solo root o `ADMIN_TOKEN`, en cada servidor, límite de 5 pruebas cada 10 minutos por servidor):

```bash
# Estado de la configuración (sin secretos)
curl -sS https://<servidor>.onrender.com/trazabilidad/api/admin/email/status -H "X-Admin-Token: $ADMIN_TOKEN"
# Verificar sin enviar (dryRun)
curl -sS -X POST https://<servidor>.onrender.com/trazabilidad/api/admin/email/test \
  -H "X-Admin-Token: $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"to":"tu-correo@ejemplo.com","dryRun":true}'
# Enviar el correo de prueba
curl -sS -X POST https://<servidor>.onrender.com/trazabilidad/api/admin/email/test \
  -H "X-Admin-Token: $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"to":"tu-correo@ejemplo.com","note":"Prueba"}'
```

Al arrancar se registra una línea `[email] proveedor=… remitente=…` (sin secretos). Prueba hacia Gmail y Outlook: con remitente de Gmail por Brevo pueden caer en spam; autenticar un dominio mejora la entrega sin cambiar código.

## Solicitudes de turno y permisos por usuario

Plan: `docs/arquitectura/2026-12-12-turnos-solicitudes-permisos.md` (ADR 0005, 0006 y 0007).

- **Solicitud de turno** (`Turn.request`): `POST/GET /turnos/api/turn-requests`, `POST /turn-requests/:turnId/cancel` y el enlace público sin sesión `GET/POST /turnos/api/public/turn-requests/:token`. Se envía por WhatsApp (solo el servidor principal; el de respaldo lo "despierta") y por correo (ambos). Jobs cada 60 s: vencer, avisar al supervisor, despachar y recordar. El token del enlace se deriva con HMAC de `JWT_SECRET`; en Mongo solo se guarda su hash.
- **Permisos por usuario** (`User.accessOverrides`): `GET/PUT /turnos/api/users/:id/access` (solo admin; auditoría en `accessAudit`). Tracer (`exchange` + `requireModuleAccess`) y Horarios (`embed`, `login` y `requireAuth`) solo exigen los overrides explícitos (`MODULE_DENIED`, `READ_ONLY`).
- **Variables**: `TURN_REQUESTS_ENABLED` y `KLOCK_ACCESS_ENFORCEMENT` (interruptores, por defecto `true`) y `APP_PUBLIC_URL` (debe estar en los dos servidores). `GET /health` informa `apiLevel: 4`.
- **Índices nuevos** (se crean solos al arrancar, `ensureTurnosIndexes`): en `turns`, parciales sobre `request.*` (`request.id`; `companyId+request.status+request.expiresAt`; `request.waTo+request.status`; `request.waMessageId`; `request.status+request.expiresAt`; `request.supervisorNotice.status`); `turnRequestTokens` (`tokenHash` único, `expiresAt` con TTL de 7 días, `requestId`); `accessAudit` (`companyId+targetUserId+at`).
- **Despliegue**: backend en el principal y en el respaldo (mismos `JWT_SECRET` y `AUTH_TOKEN_SECRET`), comprobar `apiLevel: 3` en los dos; después Klock, Tracer y Horarios. Rollback: primero los interruptores.

## Configuración de empresa, marca y trazabilidad desde Klock (API_LEVEL 4)

Plan: `docs/arquitectura/2026-12-13-configuracion-empresa-marca.md` (ADR 0008 a 0013). Sin variables de entorno nuevas.

- **`PATCH /turnos/api/settings`** (solo admin): lista blanca `SETTINGS_SPEC` (`lib/company-settings.ts`), validación por tipo y módulo, escritura puntual `settings.<clave>`; `enabledModules` solo lo cambia el root (403 `ROOT_ONLY_FIELD`). `GET /settings` agrega `lastChange`.
- **Marca**: `GET /turnos/api/companies/me/branding` (cualquier rol, ETag), `PUT /settings/branding` (versión optimista, 409 `VERSION_CONFLICT`), `PUT|DELETE /settings/branding/logo` (PNG/JPG ≤ 96 KB, colección `company_logos`). `GET /auth/session` incluye `company.branding` (sin logo).
- **Trazabilidad**: `GET|PUT /turnos/api/settings/tracer-features` (puente en el mismo proceso, solo lo que el root permitió). El panel root acepta `locationsEnabled` y `watermark*`, solo propaga `emailTo` si cambió y devuelve `tracerState` (`GET /root/companies` y `PATCH /root/companies/:id/modules`). `company_settings` guarda `adminPrefs` por clave: no hay script de migración, los documentos viejos se comportan como antes y `adminPrefs` se llena solo.
- **Auditoría**: `configAudit` (sin IP; `emailTo` enmascarado) y `GET /settings/audit`.
- **R6**: `PUT /trazabilidad/api/settings/features` responde 403 `ADMIN_REQUIRED` a sesiones de Tracer canjeadas desde Klock (con `uid`) cuyo rol no es admin. Las sesiones sin `uid` (anteriores o del flujo antiguo) no cambian.
- **Índices nuevos** (se crean solos en `ensureTurnosIndexes`): `configAudit` (`companyId+at` descendente) y `company_logos` (`companyId` único). Sin TTL en esta tanda.
- **Despliegue**: backend en el principal y en el respaldo, comprobar `apiLevel: 4` en los dos; después Klock (con `MIN_API_LEVEL` en 3), luego Tracer y Horarios. Rollback: los campos `branding`, `adminPrefs` y las colecciones nuevas se ignoran.
- **Pruebas contra Mongo real**: `MONGODB_TEST_URI=mongodb://localhost:27017 npm test` (`lib/config-mongo-real.test.ts`); crea y elimina sus propias bases.

## Cargos, documentos y Excel por WhatsApp

Sin variables de entorno nuevas.

- **Regla del catálogo del cargo**: una función sale en el editor de cargo si y solo si el panel root la muestra encendida y su padre también (marca de agua y WhatsApp unificado/Sheets son padres de sus hijos). Los módulos que el panel no controla con interruptor son "base": siempre salen en el catálogo y, para los cargos con `accessExplicit=true`, siempre cuentan como habilitados al resolver permisos (`resolveBaseAllowedModules`); los cargos legacy no cambian (`PANEL_CONTROLLED_MODULES` en `turnos/lib/position-access.ts`; mantenerla igual que `assignableFeatures` del panel).
- **`GET /root/companies`** agrega por empresa: `tracerState` siempre (valores por defecto si no hay documento en `company_settings`; se omite solo si la lectura falló), `effectiveEnabledModules` (`enabledModules ?? defaults del tipo`), `assignableModules`, `baseModules` y `controlledModules`. `PATCH /root/companies/:id/modules` devuelve `tracerState` y `tracerSynced` (`false` explícito si la sincronización falló).
- **`dataImport` ("Subir documentos a la base de datos"), `dataExport` ("Descargar documentos y reportes") y `dataWhatsapp` ("Enviar documentos por WhatsApp")**: hijas de `sheetsEnabled` (renombrada "Base de datos (DATA)"). Si no tienen valor propio heredan el de `sheetsEnabled` (permitido y de la empresa), sin migración. El root las envía como booleanos opcionales. Control por usuario (empresa + cargo) en `POST /sheets/preview`, `/sheets/import`, `POST /sheets`, `PUT /sheets/:id/rows`, `POST /sheets/:id/append` y `DELETE /sheets/:id`: 403 `{code:'FEATURE_DISABLED', details:{feature:'dataImport'}}`. Las lecturas (GET, lookup, search) no se bloquean. `dataExport` y `dataWhatsapp` solo se exigen en el servidor en `send-file`.
- **`POST /trazabilidad/api/whatsapp-web/send-file`** `{base64, fileName, mimetype, caption?, to?}`: tope 10 MB decodificado (413), solo xlsx/csv/pdf con MIME coherente con la extensión y el contenido (415), exige `dataExport` y `dataWhatsapp` efectivos, sin depender de WhatsApp unificado (403), 10 envíos por usuario por hora (429 con `Retry-After`), WhatsApp conectado (409). Destino: por defecto el configurado de la empresa; con `to` solo los destinos configurados (`whatsappDestinations`/`whatsappTo`) o, si el usuario es admin/root, un número (7-15 dígitos) o grupo (`...@g.us`) bien formado; otro caso 403 `DESTINATION_NOT_ALLOWED`. Con `async:true` responde 202 `{jobId}` como los demás `/send*`. En el servidor de respaldo (relay) el proxy reenvía el cuerpo al principal (parser de 60 MB; 10 MB decodificados son ~13,4 MB en base64).
- **Auditoría/índices**: colección `whatsapp_file_audit` (quién, cuándo, destino enmascarado, nombre, tamaño; nunca el contenido). Índices que se crean solos: `{companyId, userId, at: -1}` y TTL sobre `at` (180 días). El límite por hora se cuenta en esta colección, así vale para los dos servidores.
- **Despliegue**: backend primero (principal y respaldo); después los frontends. Los frontends en producción no se rompen: todos los campos nuevos son opcionales.

## Autenticación (resumen)

- **Turnos** emite un JWT HS256 de 8 h con `aud: "turnos"`. **Academia** emite el suyo con `aud: "academia"`. Durante la transición se aceptan tokens sin `aud`. Un token con el `aud` de otro dominio se rechaza.
- **Trazabilidad** usa sesiones propias (token HMAC). La forma nueva es `POST /trazabilidad/api/auth/exchange { turnosToken }`: canjea el JWT de Klock y toma empresa y rol **del token**. Esas sesiones son "verificadas": un `companyId` distinto en body o query responde 403. `POST /auth/session` (identidad enviada por el cliente) sigue activo mientras `TRAZABILIDAD_LEGACY_SESSION` no sea `false`.
- `/trazabilidad/api/admin/*` exige un JWT root o `X-Admin-Token`.
- `/turnos/api/whatsapp-turnos/*` exige un JWT de turnos de la misma empresa. Trazabilidad le reenvía con la cabecera interna `X-Ommex-Internal`.

## Recargos y festivos (Colombia)

`src/domains/turnos/lib/festivos.ts` calcula los festivos de cualquier año: fijos, los que mueve la Ley Emiliani y los que dependen de Pascua. También define la tabla de recargo dominical legal de la Ley 2466 de 2025: 80 % desde el 1-jul-2025, 90 % desde el 1-jul-2026 y 100 % desde el 1-jul-2027. Si la empresa configuró `recargoDominical`, se respeta ese valor.

## Despliegue

Render, con el blueprint `../render.yaml`: un servicio Docker (`Dockerfile`, `NODE_ENV=production`) en el plan Free. Los secretos tienen `sync: false` y se cargan en **Render → Environment**. Hay un segundo servicio de respaldo (`ommex-backend-2ea0`) que usan los frontends si el principal cae. Debe tener **el mismo `JWT_SECRET`** y el mismo código.

`fly.toml` y los comentarios de Fly en el Dockerfile son heredados (legacy). El despliegue real es Render.

## WhatsApp con dos servidores (principal + respaldo)

WhatsApp admite **una** conexión por dispositivo vinculado. Con dos servicios de
Render que comparten la base, la sesión pasaba de uno a otro (el principal se
dormía, despliegues, los frontends saltaban al respaldo) y cada cambio era una
desconexión.

Solución: en el servidor de **respaldo** define

| Variable | Valor |
|---|---|
| `WHATSAPP_ROLE` | `auto` (conmutación automática) o `relay` (siempre reenvía) |
| `WHATSAPP_PRIMARY_URL` | `https://ommex-backend.onrender.com` (opcional; es el valor por defecto) |

El respaldo deja de abrir WhatsApp y reenvía al principal todas las rutas
`/trazabilidad/api/whatsapp-web/*` y `/turnos/api/whatsapp-turnos/*` (estado,
QR, código, envíos, trabajos). Tampoco reanuda sesiones ni manda recordatorios.
En el principal **no** se define (si se define por error, se ignora).

### Conmutación automática (`WHATSAPP_ROLE=auto`, recomendado)

Con `auto` en el respaldo ya no hay que cambiar variables al pasar de un
servidor a otro:

1. El respaldo consulta `GET <principal>/health` cada 20 s.
2. Mientras el principal responde `200 {"status":"ok"}`, reenvía (igual que `relay`).
3. Tras **3** fallos seguidos (suspendido, caído, 503, sin respuesta en 75 s)
   atiende WhatsApp él mismo: reanuda las sesiones guardadas en Mongo (sin QR
   nuevo), envía recordatorios y solicitudes de turno.
4. Tras **2** respuestas correctas del principal vuelve a reenviar; el
   principal recupera la sesión con el permiso de `session-lease.ts` (el
   respaldo la suelta cuando no está enviando).

Estado visible sin token en `GET /health` → `whatsapp: { role, mode, primaryUp, lastCheckAt, lastChangeAt }`
(`mode` = `relay` reenvía, `local` atiende aquí).

Requisitos: el **mismo** `JWT_SECRET` y `AUTH_TOKEN_SECRET` en los dos
servidores (el principal valida los tokens que reenvía el respaldo).

Diagnóstico: cada conexión y caída queda en la colección `wa_events` (14 días)
con el código de WhatsApp, el servidor y la hora.
