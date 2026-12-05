# Paso 2 de seguridad: lo que queda pendiente después del paso 1

El paso 1 ya está en el código (rama `claude/project-structure-improvement-c2ufpz`). Añade los mecanismos nuevos y deja el comportamiento antiguo funcionando. Este documento lista lo que falta para cerrar lo viejo, **en orden**, y cómo verificar cada paso. Nada de lo que sigue está aplicado.

## 0. Antes de desplegar el paso 1 (obligatorio)

1. En **Render → ommex-backend → Environment**, comprobar que existen `JWT_SECRET`, `AUTH_TOKEN_SECRET`, `ROOT_USERNAME` y `ROOT_PASSWORD`.
   - Sin `JWT_SECRET`, el backend **no arranca** en producción. Render conserva la versión anterior, pero el deploy falla.
   - Sin `ROOT_PASSWORD`, el login root queda deshabilitado (503 `ROOT_DISABLED`).
2. Hacer lo mismo en el servicio de respaldo **ommex-backend-2ea0**, con **el mismo** `JWT_SECRET` que el principal. Si no coincide, los tokens emitidos por uno no sirven en el otro cuando hay failover.
3. Si algún cron externo llamaba a `GET /trazabilidad/api/admin/cleanup`, cambiarlo a `POST` con la cabecera `X-Admin-Token: <ADMIN_TOKEN>` y definir `ADMIN_TOKEN` en Render. El GET ya no existe y las rutas admin exigen autenticación.

## 1. Rotar secretos (hacerlo en cuanto se despliegue el paso 1)

- **Contraseña root**: la anterior estuvo escrita en el código y sigue en el historial de git, así que debe considerarse comprometida. Definir una nueva `ROOT_PASSWORD` larga y aleatoria en los dos servicios de Render. (Opcional, fase 2: guardar un hash bcrypt en `ROOT_PASSWORD_HASH` en lugar del texto plano.)
- **`JWT_SECRET`**: si alguna vez faltó en producción, los tokens se firmaron con el valor de desarrollo, que es público. Rotarlo en los dos servicios a la vez. Efecto: todos los usuarios de Klock tendrán que volver a iniciar sesión una vez. También dejan de valer los enlaces públicos firmados (`/share?s=`) y la clave interna se renueva sola.
- **`AUTH_TOKEN_SECRET`**: rotarlo invalida las sesiones de Tracer, que se renuevan solas por el canje.

## 2. Cerrar el login antiguo de Tracer

Hoy `POST /trazabilidad/api/auth/session` emite una sesión para cualquier `companyId`/`role` que mande el cliente (QA-02). El paso 1 añadió `POST /auth/exchange` y Tracer ya lo usa primero.

1. Desplegar backend, Klock y Tracer con el paso 1.
2. Durante unos días, revisar en los logs de Render cuántas veces aparece `[trazabilidad] sesión legacy sin turnosToken`. Si aparece, averiguar desde dónde se abre Tracer (por ejemplo, un dominio de Klock que no está en la allowlist: añadirlo con `VITE_HOST_ORIGINS` en Vercel de Tracer, o ampliar `isTracerOrigin` en Klock).
3. Cuando el contador esté en 0: en `render.yaml` (o en Render → Environment) poner `TRAZABILIDAD_LEGACY_SESSION=false`. `/auth/session` responderá 410.
4. Después, en el código:
   - Quitar de Tracer el respaldo `requestSessionToken` (`src/lib/auth.ts`) y de Klock los parámetros `companyId/user/role` en la URL del iframe (`TrazabilidadPage.tsx`). Tracer puede leer la identidad del token canjeado.
   - Hacer que el middleware de tenant (`trazabilidad/middleware/tenant.ts`) aplique a **todas** las sesiones, no solo a las verificadas.
   - Cubrir el resto del IDOR (QA-03): las rutas que buscan solo por `trackingCode` (`operations.ts`, `photos.ts`) deben filtrar también por `companyId` de la sesión. Hoy solo `attachment`, `send-email` y `share-link` lo comprueban.

## 3. Exigir `aud` en los JWT

El paso 1 emite `aud` (`turnos` / `academia`) y todavía acepta tokens sin `aud`.

- Pasadas **24 h** desde el despliegue (los tokens duran 8 h), cambiar `verifyJwt` en `src/core/jwt.ts` para rechazar tokens sin `aud`.
- Revisar que el frontend externo de Horarios no envíe un JWT de turnos directamente a `/academia/api` (salvo a `/auth/embed`, que es correcto). Si lo hace, se rompería ya en el paso 1 y habría que ampliar las audiencias aceptadas por academia.

## 4. CORS y CSP con allowlist explícita (QW8 / QA-21, no aplicado)

- `src/app.ts` acepta cualquier `*.vercel.app`, `*.onrender.com` y `*.fly.dev`, además de `localhost` en producción. Cambiarlo por `CORS_ORIGINS` (lista separada por comas) y regex limitadas a los proyectos propios (`asignacion-register`, `ommex-tracer`, `academia-product`). Antes, listar en Vercel todos los dominios en uso.
- `micro-ommex_traser/vercel.json`: `frame-ancestors 'self' https://asignacion-register.vercel.app https://asignacion-register-*.vercel.app` en lugar de `https://*.vercel.app`.

## 5. Cambios que requieren decisión de producto (no implementados)

### QA-01: el login de Turnos solo pide el número de documento

Hoy `POST /turnos/api/auth/login { numeroDocumento }` devuelve un JWT de 8 h sin ningún secreto. La biometría se pide en el frontend **después** de emitir el token. El rate limit del paso 1 frena la fuerza bruta (20 intentos fallidos cada 15 min por IP), pero no impide entrar a quien conozca una cédula.

Propuesta (elegir una):
1. **PIN por usuario** (como Academia): `{ numeroDocumento, pin }`, con el PIN guardado como hash bcrypt. El alta del PIN se hace por un enlace de invitación de un solo uso (WhatsApp o correo) o la asigna el admin.
2. **Token en dos fases**: el login con documento devuelve un token `scope: 'pre-2fa'` (5 min) que solo sirve para completar WebAuthn o la verificación facial **en el servidor**. El JWT completo se emite solo después de verificar ese factor.
3. Mínimo inmediato: exigir PIN o WebAuthn solo a los roles `admin` y `supervisor`.

Impacto: cambia la pantalla de login de Klock y obliga a los usuarios actuales a crear su PIN o pasar por la invitación. Requiere comunicarlo antes.

### QA-11: cualquiera puede crear el PIN de Academia en el primer login

`academia/routes/auth.ts` (`step: 'create-pin'`) permite fijar el PIN de un usuario que aún no lo tiene con solo conocer su documento.

Propuesta: permitir `create-pin` únicamente (a) con un código de invitación de un solo uso enviado por WhatsApp o correo, o (b) desde una sesión de Turnos verificada (`/auth/embed`). Los usuarios que ya tienen PIN no se ven afectados. Los que no lo tienen necesitarán la invitación.

## 6. Recargos: datos existentes y otros valores fijos

- **Empresas con `recargoDominical: 75` guardado.** Antes, `getDefaultSettings` escribía 75 en los ajustes de toda empresa nueva, y Klock no tiene pantalla para cambiarlo. Como el código respeta el valor configurado, esas empresas seguirán con 75 % aunque la ley exija 80/90/100 %. Recomendación (decisión del negocio): borrar ese valor para que aplique la tabla legal, por ejemplo:
  ```js
  db.companies.updateMany({ 'settings.recargoDominical': 75 }, { $unset: { 'settings.recargoDominical': '' } })
  ```
  Antes de ejecutarlo, confirmar con cada cliente que nadie configuró 75 a propósito.
- **Recargo festivo**: el valor por defecto es 100 %, igual o superior a lo que exige la Ley 2466 (80/90/100 %). No se cambió.
- **Recargo nocturno**: 35 % fijo, que es el valor del CST. La Ley 2466 no lo cambió. No se cambió.
- **Inicio de la jornada nocturna**: el valor por defecto es 19:00 (Ley 2466, vigente desde el 25-dic-2025). Para turnos **anteriores** a esa fecha la ley ponía las 21:00. Si se recalculan horas históricas, hacer `nocturnoInicioHora` dependiente de la fecha. No se cambió porque solo afecta a recálculos de turnos de 2025.
- **`jornadaOrdinaria` = 8 h/día**: la Ley 2101 bajó la jornada semanal a 42 h desde el 15-jul-2026. El código calcula horas extra **por día** (más de 8 h), no por semana. Con 42 h repartidas en 5 o 6 días, el umbral diario depende de cada empresa (7 h u 8,4 h). Conviene revisarlo con el área de nómina. No se cambió.

## 7. Otros pendientes de QA (no aplicados por riesgo o tamaño)

| Bug | Por qué queda pendiente |
|---|---|
| QA-03 IDOR completo en trazabilidad | Cambio mecánico pero extenso (`operations.ts`, `photos.ts`, `received.ts`). Ver punto 2.4 |
| QA-13 `readDatabase()` en el login de turnos y en otros ~130 sitios | Refactor por dominio (fase 2). Solo se quitó el del middleware de academia |
| QA-14 middlewares *fail-open* si la base falla | Cambiarlos a *fail-closed* corta la operación cuando Atlas tiene picos. Decidirlo junto con el monitoreo |
| QA-16 resto de `catch` que devuelven 500 | Solo se corrigieron los de login, sesión y registro. El resto requiere pasar a `next(err)` ruta por ruta |
| QA-20 SSRF en `googleMapsUrl` (locations) | Requiere allowlist de hosts de Google Maps y pruebas con enlaces reales |
| QA-23/24 dependencias vulnerables (`xlsx`, `nodemailer`, `react-router-dom`) | Actualizaciones con posible cambio de API. Probarlas aparte |
| QA-32 Dockerfile con `npm install` | Cambiar a `npm ci` (el lockfile ya está al día). No se hizo para no tocar el build de Render en este paso |
| QA-33 Swagger público en producción | Ocultarlo puede afectar a integradores. Decidirlo |
| QA-10 botón "copiar enlace público" en Tracer | El backend ya da `GET /operations/:code/share-link`. Falta el botón en la UI |
