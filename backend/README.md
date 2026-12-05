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
| `SMTP_*` / `RESEND_*` | Para correo | Envío de registros por correo |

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
| `WHATSAPP_ROLE` | `relay` |
| `WHATSAPP_PRIMARY_URL` | `https://ommex-backend.onrender.com` (opcional; es el valor por defecto) |

El respaldo deja de abrir WhatsApp y reenvía al principal todas las rutas
`/trazabilidad/api/whatsapp-web/*` y `/turnos/api/whatsapp-turnos/*` (estado,
QR, código, envíos, trabajos). Tampoco reanuda sesiones ni manda recordatorios.
En el principal **no** se define (si se define por error, se ignora).

Requisitos: el **mismo** `JWT_SECRET` y `AUTH_TOKEN_SECRET` en los dos
servidores (el principal valida los tokens que reenvía el respaldo).

Diagnóstico: cada conexión y caída queda en la colección `wa_events` (14 días)
con el código de WhatsApp, el servidor y la hora.
