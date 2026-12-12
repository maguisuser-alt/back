# Solicitudes de turno con respuesta y permisos por usuario (Klock, Tracer y Horarios)

- **Fecha:** 2026-12-12
- **Autor:** architect
- **Estado:** propuesta para implementar en esta tanda (1–2 días, dos carriles)
- **Insumo:** `/home/user/reportes/15-mercado-turnos-permisos.md` (market-researcher)
- **ADR:** [0005 solicitud de turno con token público](adr/0005-solicitud-turno-token-publico.md) · [0006 permisos por usuario con overrides](adr/0006-permisos-por-usuario-overrides.md) · [0007 cumplimiento de módulo y nivel en Tracer y Horarios](adr/0007-enforcement-modulo-nivel-tracer-horarios.md)
- **Línea base verificada:** `npm test` → 295 pruebas, 295 pasan; `npx tsc --noEmit -p .` sin errores (backend, 2026-12-12).

---

## 0. Resumen

El dueño del producto pidió: *"enviar las solicitudes de los turnos a los usuarios y recibir la respuesta; ajustar los permisos de los usuarios, incluidos los de trazabilidad y horarios"*.

Esta iteración entrega cinco piezas:

1. **Solicitud de turno** (`Turn.request`). Tiene estado propio (`enviada → aceptada | rechazada | vencida | cancelada`), vencimiento y un recordatorio. Se envía por WhatsApp y por correo (Brevo), con un enlace público `/turno/:token` que no exige iniciar sesión. Admite envío masivo y avisa al supervisor. Hay un tablero de "pendientes de respuesta". **`Turn.estado` no cambia de significado.** La solicitud solo lo mueve a `confirmado` o `rechazado`, igual que lo hace hoy el botón del empleado.
2. **Respuesta por WhatsApp ligada al turno.** Se empareja en `persistInbound` con tres reglas en orden: botón con el id de la solicitud, mensaje citado y única solicitud pendiente del número. Si hay ambigüedad, no se cambia nada.
3. **Autorización de `PATCH /turns/:id/status`.** Un operativo solo responde sus propios turnos. Los supervisores siguen aprobando con `checkIn` y, si confirman antes de la entrada, queda registrado como "en nombre de" (no se rompe la tabla de gestión que está en producción).
4. **Permisos por usuario.** `User.accessOverrides { grant, deny, levels }` se aplica sobre el cargo y se limita a los módulos de la empresa. `deny` puede quitar trazabilidad. Lo gestiona un endpoint solo para admin, con auditoría. Los usuarios sin overrides quedan exactamente igual.
5. **Cumplimiento en Tracer y Horarios.** Se aplica en el canje de token (`/trazabilidad/api/auth/exchange`, `/academia/api/auth/embed` y `/academia/api/auth/login`) y en un middleware que bloquea escrituras con nivel `view`. **Solo actúa cuando el admin puso un override explícito para ese módulo.**

**Orden de implementación:**

1. backend-dev: tipos, permisos y `/status`.
2. backend-dev: API de solicitudes, enlace y correo.
3. backend-dev: WhatsApp (despacho e inbound), jobs y cumplimiento en Tracer y Horarios.
4. fullstack-ui avanza en paralelo contra los contratos de la §5: matriz de permisos, página pública, tablero y envío masivo. Al final hace los cambios mínimos en Tracer y Horarios.
5. Despliegue: backend en los dos servidores (`API_LEVEL=3`), después Klock (`MIN_API_LEVEL=3`), después Tracer y Horarios.

---

## 1. Contexto y verificación del informe de mercado

### 1.1 Huecos H1–H12

| Hueco | Veredicto | Evidencia (archivo:línea) | Comentario |
|---|---|---|---|
| H1 sin permisos por usuario | **Confirmado** | `back/backend/src/domains/turnos/routes/users.ts:242-252` (PATCH solo acepta datos, `role`, `positionId` y `activa`); `turnos/types.ts:584-617` (`User` sin campos de permisos) | **Matiz nuevo:** `users.ts:265` asigna `role` sin validarlo. Un admin puede degradarse a sí mismo o dejar la empresa sin admin. `checkStatusChange` (`lib/user-admin.ts:27-45`) solo protege `activa`. Se corrige en esta iteración (§5.4). |
| H2 trazabilidad no se puede denegar | **Confirmado** | `turnos/lib/access.ts:106-111` y `:124-129` (módulo global que se fuerza) | Se resuelve con `deny` (§4.2). |
| H3 academia solo por cargo y sin niveles | **Matiz** | `turnos/lib/access.ts:97-114` (cargo); `academia/lib/access.ts:65-91` (niveles de Horarios por rol, no por usuario) | Es peor de lo que dice el informe: **el backend de Horarios no comprueba el módulo `academia` de Klock en ningún punto.** `academia/routes/auth.ts:31-88` (embed) deja entrar a cualquier usuario activo de turnos, y `:188-273` (login con documento y PIN) también. Solo lo oculta el front (`Asignacion-register/src/pages/AcademiaPage.tsx:28`, `layouts/DashboardLayout.tsx:93-98`). |
| H4 Tracer sin comprobar módulo ni nivel | **Confirmado (verificado a fondo)** | `trazabilidad/routes/auth.ts:51-93` (exchange: solo firma, empresa y usuario activos); `trazabilidad/index.ts:57-65` (`protectedRoute = [requireToken, enforceSessionTenant]`); `trazabilidad/lib/auth.ts:89-97` (el token **no lleva userId**) | **Matiz crítico:** Tracer vuelve al flujo antiguo `/auth/session` ante cualquier 4xx del exchange (`micro-ommex_traser/src/lib/auth.ts:146-147` y `:201`), y `TRAZABILIDAD_LEGACY_SESSION="true"` en producción (`back/render.yaml:59-60`). Por eso **un bloqueo en el exchange se puede saltar por el flujo antiguo** mientras siga encendido (§7.3, riesgo R1). |
| H5 `/status` no comprueba al asignado | **Confirmado, con matiz** | `turnos/routes/turns.ts:311-318` | Un operativo puede confirmar o rechazar **cualquier** turno de su empresa, y en **su propio** turno puede poner cualquier estado (`finalizado`, `en_proceso`), saltándose la marcación. **Matiz:** la tabla de gestión que está en producción deja a admin y supervisor "Confirmar/Rechazar" turnos ajenos antes del `checkIn` (`Asignacion-register/src/pages/TurnAssignmentsPage.tsx:1546-1560`), y `AttendanceAdminPage.tsx:1049` hace un PATCH con el mismo estado al editar. "Solo el asignado" al pie de la letra rompería esas pantallas. Decisión en §5.3. |
| H6 la respuesta por WhatsApp no actualiza el turno | **Confirmado** | `turnos/lib/whatsapp-turnos.ts:32-65` | Además, no guarda el id del mensaje citado (`contextInfo.stanzaId`) ni `key.remoteJidAlt` (Baileys 7.1.0 lo trae para los JID `@lid`). El id saliente que devuelve `send-turn-confirmation` no se persiste (`routes/whatsapp-turnos.ts:338-340`). |
| H7 sin vencimiento, recordatorio ni aviso al supervisor | **Confirmado** | `confirmedDeadline` se calcula (`turns.ts:19-23,145,196,499`) pero ningún job lo usa | **Matiz:** `buildConfirmedDeadline` usa la zona horaria del servidor (`new Date('${fecha}T${hora}:00')`). En Render (UTC) queda 5 h desfasado frente a Bogotá. Las fechas nuevas usan `zonedTimeToMs` (`lib/geo.ts:32`). |
| H8 permutas sin notificación | **Confirmado** | `turnos/routes/swaps.ts` (no hay ningún `sendTemplate` ni `sendEmail`) | Queda fuera de esta iteración. |
| H9 envío desde el cliente sin cola | **Confirmado** | `Asignacion-register/src/pages/AttendanceAdminPage.tsx:868-884` (bucle `send-turn-confirmation`) | Lo reemplaza el envío masivo del servidor con despacho reintentable (§6.1). |
| H10 assign no guarda `assignedToUserName` | **Confirmado** | `turns.ts:244-247` | Además solo acepta el rol `operativo` (`:236`), mientras `POST /` acepta supervisor (`:98`). Se corrige el nombre (una línea) y el rol queda igual. |
| H11 `permissionLevels` no se aplica en el backend | **Confirmado** | `resolvePermissionLevels` solo se devuelve en `turnos/routes/auth.ts:174,223`, `academia/routes/auth.ts:78,261` y `academia/routes/companies.ts:49` | **Matiz clave:** los niveles por defecto dan `view` en `trazabilidad` a los operativos (`turnos/lib/access.ts:172-173`), que hoy **sí escriben** en Tracer. Exigir esos niveles por defecto rompería a todos los operativos. Por eso solo se exigen los overrides explícitos (ADR 0007). |
| H12 ajustes de Tracer solo por empresa | **Confirmado** | `turnos/types.ts:526-540` | Queda fuera de esta iteración. |

### 1.2 Otras afirmaciones del informe

- "`turno_confirmacion` … enabled=false por defecto" (`routes/whatsapp-config.ts:80`): es correcto, pero **`sendTemplate` ignora `enabled`** (`lib/whatsapp-templates.ts:108-152`). Hoy la confirmación se envía aunque esté "apagada". El envío de solicitudes también la ignora, porque es una acción explícita del supervisor.
- "Recordatorios: jobs/sendTurnReminders.ts (patrón reutilizable)": es correcto. Ojo: la sesión de WhatsApp es **por usuario** (`routes/whatsapp-turnos.ts:54-62`, `jobs/sendTurnReminders.ts:110-114`). El despacho elige primero la sesión de quien envía y, si no está abierta, la de la empresa.
- "Enlace con token: UserInvitation": es correcto, pero guarda el token **en claro** (`types.ts:680-696`) y **no es de un solo uso** (`routes/auth.ts:393-396`). No se copia ese patrón (ADR 0005).

### 1.3 Hallazgos nuevos que afectan al alcance

| Id | Hallazgo | Evidencia | Tratamiento |
|---|---|---|---|
| N1 | `send-turn-confirmation` y `turn-template` buscan el turno **sin filtrar por empresa** (IDOR entre empresas con cualquier JWT válido) | `routes/whatsapp-turnos.ts:270,320` | Se corrige (tarea B12). |
| N2 | `updateTurn` hace `$set` del documento completo, así que una escritura concurrente pisa la otra | `lib/database.ts:288-292` | `updateTurn` deja de escribir `request`, y la solicitud solo se modifica con actualizaciones condicionales (§8.4). |
| N3 | `readDatabase()` lee 19 colecciones completas en cada `/status`, `assign`, etc. | `lib/database.ts:124-151` | El código nuevo no lo usa. Las rutas viejas no se refactorizan (riesgo R6). |
| N4 | Los tokens de Tracer no llevan `userId`, así que no se puede revocar por usuario | `trazabilidad/lib/auth.ts:89-97` | Se añade el claim opcional `uid` (ADR 0007). |
| N5 | La API ya tiene un nivel de compatibilidad (`API_LEVEL=2`, `app.ts:74`) que los frontends comprueban (`backend-failover.ts:50`) | | Se sube a 3 (§9). |
| N6 | La cola offline de Tracer **descarta** las escrituras que reciben 4xx | `micro-ommex_traser/src/lib/sync-queue.ts:160-165` | Tracer bloquea las escrituras en el cliente cuando el nivel es `view`, antes de encolarlas (§10.3). |

---

## 2. Arquitectura objetivo

### 2.1 Módulos y responsabilidades

```mermaid
flowchart LR
  subgraph Klock[Klock - Asignacion-register]
    AAP[AttendanceAdminPage\ncrear turnos + Enviar solicitud]
    TAP[TurnAssignmentsPage\nempleado responde · tablero Solicitudes]
    UAM[UserAccessModal\nmatriz de permisos]
    PUB[/turno/:token\nTurnRequestPublicPage/]
  end
  subgraph Back[back/backend - dominio turnos]
    TR[routes/turn-requests.ts]
    PTR[routes/public-turn-requests.ts]
    TS[routes/turns.ts PATCH /status]
    UA[routes/users.ts /:id/access]
    LTR[lib/turn-requests.ts\nmáquina de estados]
    LIN[lib/turn-request-inbound.ts\nemparejador WhatsApp]
    LNT[lib/turn-request-notify.ts\nWhatsApp + correo]
    JOB[jobs/turnRequests.ts\ndespacho · vencer · recordar]
    AO[lib/access-overrides.ts\nlib/klock-access.ts]
  end
  subgraph Prod[Productos]
    TRZ[trazabilidad: exchange + requireModuleAccess]
    ACA[academia: embed/login + requireAuth]
    TRC[Tracer front]
    HOR[Horarios front]
  end
  AAP -->|POST /turn-requests| TR
  TAP -->|PATCH /turns/:id/status| TS
  TAP -->|GET /turn-requests| TR
  UAM -->|GET/PUT /users/:id/access| UA
  PUB -->|GET/POST /public/turn-requests/:token| PTR
  TR --> LTR
  PTR --> LTR
  TS --> LTR
  LIN --> LTR
  JOB --> LTR
  JOB --> LNT
  UA --> AO
  TRZ --> AO
  ACA --> AO
  TRC --> TRZ
  HOR --> ACA
```

- **`lib/turn-requests.ts`** es el único punto que cambia `Turn.request` (y, de paso, `estado` y `rejectionReason`). Lo llaman las cuatro vías de respuesta (enlace, WhatsApp, app y supervisor), el job y las rutas.
- **`lib/access-overrides.ts`** contiene funciones puras para validar y aplicar overrides. **`lib/klock-access.ts`** hace la lectura puntual con caché de 15 s, y la usan Tracer y Horarios.
- **Archivos grandes:** no se parte `turns.ts` ni `AttendanceAdminPage.tsx`. Todo lo nuevo va en archivos nuevos y en las páginas solo se añaden puntos de montaje (un botón, un modal o una pestaña).

### 2.2 Flujo por rol

| Rol | Qué hace en esta iteración |
|---|---|
| **Admin** | Crea turnos y envía solicitudes (una o varias), ve el tablero, reenvía y cancela. Edita los permisos de cada usuario (no los de otros admins ni los suyos). Recibe correo cuando alguien rechaza o deja vencer una solicitud que envió. |
| **Supervisor** (por rol o porque su cargo contiene "supervisor") | Igual que el admin en solicitudes y tablero. No edita permisos. Si confirma o rechaza un turno ajeno antes del `checkIn`, queda como "en nombre de". |
| **Operativo** | Recibe la solicitud por WhatsApp o correo, responde con los botones, con el enlace (sin login) o desde la app. Solo puede cambiar el estado de **sus** turnos y solo a `confirmado` o `rechazado`. |
| **Root** | Sin cambios: su JWT de root sigue entrando a Tracer y Horarios sin comprobar overrides. |

---

## 3. Máquina de estados de la solicitud

```mermaid
stateDiagram-v2
  [*] --> enviada: POST /turn-requests
  enviada --> aceptada: trabajador (enlace · WhatsApp · app) / supervisor en nombre de
  enviada --> rechazada: trabajador (motivo) / supervisor en nombre de
  enviada --> vencida: job o lectura (now >= expiresAt)
  enviada --> cancelada: supervisor · reasignar · cambiar fecha u hora · borrar turno · reenviar
  vencida --> aceptada: app (late=true)
  vencida --> rechazada: app (late=true)
  aceptada --> rechazada: app (el trabajador cambia de opinión, como hoy)
  aceptada --> enviada: reenviar (nuevo id, attempt+1)
  rechazada --> enviada: reenviar
  vencida --> enviada: reenviar
  cancelada --> enviada: reenviar
```

**Efecto sobre `Turn.estado`.** `estado` conserva su significado y los frontends en producción no cambian:

| Transición de la solicitud | Efecto en el turno |
|---|---|
| `→ aceptada` | Si `estado ∈ {pendiente, asignado}` y no hay `checkIn`, pasa a `estado = 'confirmado'` (lo mismo que hace hoy `turns.ts:332-336`). En otro caso, no cambia. |
| `→ rechazada` | `estado = 'rechazado'`, `rejectionReason`, y se añade una `novedad` de tipo `rechazo` (lo mismo que `turns.ts:339-352`). |
| `→ vencida` / `→ cancelada` | No cambia. **El silencio no es aceptación** y la decisión final es humana (Ley 1010/2006). |
| `PATCH /status` del asignado (`confirmado`/`rechazado`) | La solicitud en `enviada` o `vencida` pasa a `aceptada` o `rechazada` con `via:'app'` (`late:true` si estaba vencida). |
| `PATCH /status` de un supervisor sobre un turno ajeno sin `checkIn` | La solicitud pasa a `aceptada` o `rechazada` con `via:'supervisor'`, `onBehalf:true` y `respondedByUserId`. |
| Aprobación del supervisor con `checkIn` (firma) | No toca la solicitud. |

El enlace público y WhatsApp **solo** actúan sobre una solicitud en `enviada`. Las transiciones desde `vencida` solo ocurren desde la app, para no romper el comportamiento actual del botón "Confirmar asistencia".

---

## 4. Modelo de datos

### 4.1 `turns.request` (subdocumento opcional, colección `turns`)

```ts
// back/backend/src/domains/turnos/types.ts (nuevo)
export type TurnRequestStatus = 'enviada' | 'aceptada' | 'rechazada' | 'vencida' | 'cancelada'
export type TurnRequestVia = 'whatsapp' | 'correo' | 'enlace' | 'app' | 'supervisor'
export type TurnRequestChannelName = 'whatsapp' | 'correo'

export type TurnRequestChannelState = {
  status: 'pendiente' | 'enviando' | 'enviado' | 'fallido' | 'omitido'
  attempts: number              // 0..3
  nextAttemptAt?: string        // ISO; backoff 1 → 5 → 15 min
  claimedAt?: string            // reclamo para que dos servidores no envíen lo mismo
  sentAt?: string
  messageId?: string            // id de WhatsApp o de Brevo
  error?: string                // mensaje saneado (≤ 200), sin datos personales
}

export type TurnRequestEvent = {
  at: string
  type: 'enviada' | 'reenviada' | 'recordatorio' | 'aceptada' | 'rechazada' | 'vencida'
      | 'cancelada' | 'canal_fallido' | 'respuesta_ambigua' | 'remitente_no_coincide' | 'ayuda'
  via?: TurnRequestVia
  byUserId?: string
  note?: string                 // ≤ 200
}

export type TurnRequest = {
  id: string                    // 'treq_' + 12 caracteres base62 (no es secreto)
  status: TurnRequestStatus
  attempt: number               // 1 al enviar; +1 en cada reenvío
  sentAt: string
  sentByUserId: string
  sentByUserName?: string
  expiresAt: string             // ISO UTC
  reminderAt?: string           // ausente si la ventana es menor de 2 h
  reminderSentAt?: string
  respondedAt?: string
  respondedVia?: TurnRequestVia
  respondedByUserId?: string
  onBehalf?: boolean            // respuesta registrada por un supervisor
  late?: boolean                // respuesta desde la app después de vencer
  reason?: string               // motivo de rechazo (3..500)
  cancelReason?: 'manual' | 'reasignado' | 'horario_cambiado' | 'reenviada'
  message?: string              // plantilla editada en el envío (≤ 1000), opcional
  channels: {
    whatsapp?: TurnRequestChannelState
    correo?: TurnRequestChannelState
    enlace?: { sharedManually: boolean }   // el supervisor pidió el enlace para compartirlo a mano
  }
  waTo?: string                 // dígitos normalizados del destino (normalizePhone)
  waMessageId?: string          // id del mensaje con botones (para el mensaje citado)
  supervisorNotice?: { status: 'pendiente' | 'enviando' | 'enviado' | 'omitido'; sentAt?: string }
  events: TurnRequestEvent[]    // se recorta a los 30 más recientes ($push con $slice: -30)
}

// Turn: se añade un único campo opcional
//   request?: TurnRequest
```

- **Obligatorios dentro de `request`:** `id`, `status`, `attempt`, `sentAt`, `sentByUserId`, `expiresAt`, `channels` y `events`. El resto es opcional.
- **Documentos viejos:** no tienen `request`. Los frontends no muestran insignia y todo funciona como hoy. **No hay migración.**
- **El subdocumento no guarda secretos:** el token no está ni en claro ni en hash. Por eso `GET /turns` puede seguir devolviendo el turno completo.

### 4.2 `users.accessOverrides` (opcional, colección `users`)

```ts
export type AccessOverrides = {
  grant?: AccessModule[]                                  // añade (∩ módulos de la empresa)
  deny?: AccessModule[]                                   // quita (gana sobre grant, cargo y módulos globales)
  levels?: Partial<Record<AccessModule, PermissionLevel>> // 'none' | 'view' | 'edit' | 'full'
  version: number                                         // concurrencia optimista (1, 2, …)
  updatedAt: string
  updatedByUserId: string
}
// User: accessOverrides?: AccessOverrides
```

**Resolución** (solo para roles distintos de `admin`; **los admin ignoran los overrides**):

```
base       = resolveAllowedModules_hoy(user)           // sin cambios: cargo o rol + 'trazabilidad' global
si no hay overrides → devolver base                     // compatibilidad exacta
mods       = base ∪ (grant ∩ companyModules)
mods       = mods − deny − { m | levels[m] = 'none' }
niveles    = resolvePermissionLevels_hoy(mods)         // mismos defaults de hoy
niveles[m] = levels[m]  si levels[m] ∈ {view, edit, full} y m ∈ mods
```

Los niveles usan el tipo que ya existe, `PermissionLevel = 'none' | 'view' | 'edit' | 'full'` (`types.ts:558`). No se crea `admin`, porque `full` cumple ese papel.

**Validación:**

- Cada módulo debe ser un `AccessModule` conocido.
- Máximo 40 elementos por lista.
- Un módulo no puede estar a la vez en `grant` y en `deny` (400).
- `levels` solo admite valores de `PermissionLevel`.
- `grant` de un módulo que la empresa no tiene: se guarda, pero no surte efecto, y la respuesta lo marca en `ignored`.

### 4.3 Colecciones nuevas (base `turnos`)

**`turnRequestTokens`.** Busca el token del enlace por su hash. El token **no se guarda**: se deriva con HMAC (ADR 0005).

```ts
type TurnRequestTokenDoc = {
  tokenHash: string        // sha256(token) en hex
  turnId: string
  requestId: string
  companyId: string
  expiresAt: Date          // Date (no ISO) para el índice TTL; = request.expiresAt
  usedAt?: Date
  usedDecision?: 'aceptar' | 'rechazar'
  createdAt: Date
}
```

**`accessAudit`.** Auditoría de los cambios de permisos y de rol.

```ts
type AccessAuditDoc = {
  id: string
  companyId: string
  action: 'access.update' | 'access.clear' | 'role.update'
  actorUserId: string
  actorName?: string
  targetUserId: string
  targetName?: string
  before: AccessOverrides | { role: string } | null
  after: AccessOverrides | { role: string } | null
  at: string               // ISO
}
```

No se guarda la IP (minimización, Ley 1581). Con quién y cuándo basta.

**`whatsapp_turnos_messages`** (ya existe; se añaden campos opcionales a los entrantes): `quotedId`, `senderPhone`, `turnRequestMatch { turnId?, requestId?, rule: 'boton' | 'citado' | 'unico_pendiente', result: 'aplicada' | 'duplicada' | 'ambigua' | 'sin_coincidencia' | 'remitente_no_coincide' }`.

### 4.4 Índices (en `ensureTurnosIndexes`, `lib/mongodb.ts:68-83`, idempotentes y pequeños)

| Colección | Índice | Opciones | Para qué |
|---|---|---|---|
| `turns` | `{ 'request.id': 1 }` | `partialFilterExpression: { 'request.id': { $exists: true } }` | Respuesta por botón y por enlace. |
| `turns` | `{ companyId: 1, 'request.status': 1, 'request.expiresAt': 1 }` | parcial, igual que el anterior | Tablero y vencimiento. |
| `turns` | `{ 'request.waTo': 1, 'request.status': 1 }` | parcial | Regla "única pendiente del número". |
| `turns` | `{ 'request.waMessageId': 1 }` | parcial | Regla del mensaje citado. |
| `turnRequestTokens` | `{ tokenHash: 1 }` | `unique: true` | Búsqueda del token. |
| `turnRequestTokens` | `{ expiresAt: 1 }` | `expireAfterSeconds: 604800` (7 días después de vencer) | Limpieza automática. Mientras tanto, el enlace responde "venció" en vez de "no existe". |
| `turnRequestTokens` | `{ requestId: 1 }` | | Invalidar tokens al cancelar o reenviar. |
| `accessAudit` | `{ companyId: 1, targetUserId: 1, at: -1 }` | | Historial por usuario. |

Los índices parciales no ocupan espacio en los turnos sin solicitud, lo que cuenta en Atlas M0 (512 MB).

---

## 5. Contratos de API

Todas las rutas van bajo el backend unificado (`https://<host>/turnos/api/...`, etc.). Los errores siguen el formato que ya existe: `{ message: string, code?: string }`. Express responde `404 { code: 'NOT_FOUND' }` a las rutas que no existen (`core/http.ts:49-51`). El frontend nuevo lo traduce como *"Esta función aún no está disponible en el servidor. Intenta en unos minutos."*

### 5.1 Solicitudes (autenticado)

**Permiso `canManageTurnRequests(user)`** (nueva función pura en `lib/turn-requests.ts`): `role === 'admin'` **o** supervisor (por rol o porque su cargo contiene "supervisor", igual que `requireRole`) **o** nivel efectivo `edit` o `full` en `turnos-fijos` o `turnos-rotativos`. Así coincide con quien ve hoy "Crear turno" (`AttendanceAdminPage.tsx:1167`).

#### `POST /turnos/api/turn-requests` (enviar una o varias solicitudes)

```ts
type CreateTurnRequestsBody = {
  turnIds: string[]                          // 1..50, sin repetidos
  channels?: Array<'whatsapp' | 'correo' | 'enlace'>   // por defecto ['whatsapp', 'correo']
  expiresAt?: string                         // ISO; > now + 15 min y ≤ inicio del turno
  message?: string                           // plantilla editada (≤ 1000); placeholders §6.1
  resend?: boolean                           // true = cancela la vigente y crea una nueva
}

type CreateTurnRequestResult =
  | { turnId: string; ok: true; deduped: boolean; request: TurnRequestPublicView; publicUrl?: string }
  | { turnId: string; ok: false; error: { code: TurnRequestErrorCode; message: string } }

type TurnRequestErrorCode =
  | 'TURN_NOT_FOUND' | 'NO_ASSIGNEE' | 'TURN_STARTED' | 'TURN_TOO_SOON'
  | 'ALREADY_RESPONDED' | 'ALREADY_CONFIRMED' | 'INVALID_STATE' | 'NO_CHANNEL'

type CreateTurnRequestsResponse = {
  results: CreateTurnRequestResult[]
  summary: { created: number; deduped: number; failed: number }
}

/** Lo que ve la UI (sin eventos completos ni datos de canal internos). */
type TurnRequestPublicView = Pick<TurnRequest,
  'id' | 'status' | 'attempt' | 'sentAt' | 'sentByUserName' | 'expiresAt' | 'reminderAt'
  | 'respondedAt' | 'respondedVia' | 'onBehalf' | 'late' | 'reason' | 'cancelReason'> & {
  channels: { whatsapp?: TurnRequestChannelState['status']; correo?: TurnRequestChannelState['status']; enlace?: boolean }
}
```

**Reglas por turno:**

- El turno es de la empresa del token. Si no, `TURN_NOT_FOUND`.
- Tiene `assignedToUserId`. Si no, `NO_ASSIGNEE`.
- Sin `checkIn`. Si no, `TURN_STARTED`.
- `estado ∈ {pendiente, asignado}`. Si está `confirmado` y `!resend`, `ALREADY_CONFIRMED`.
- Inicio (`zonedTimeToMs(fecha, hora, company.settings.timezone)`) > now + 15 min. Si no, `TURN_TOO_SOON`.
- Si ya hay una solicitud `enviada` y `!resend`: `ok:true, deduped:true`, sin reenviar.
- Si ya hay una solicitud en `aceptada` o `rechazada` y `!resend`: `ALREADY_RESPONDED`.
- Con `resend`: la anterior pasa a `cancelada (reenviada)` si seguía `enviada`, se borra su token y se crea otra con `attempt+1`.
- Canales: `whatsapp` exige `ENABLE_WHATSAPP_TURNOS=true` y que el trabajador tenga `telefono`; si no, el canal queda `omitido`. `correo` exige un correo válido que no termine en `.local`; si no, `omitido`. Si todos los canales quedan omitidos y no se pidió `enlace`, el turno da `NO_CHANNEL`.
- **`expiresAt` por defecto:** inicio − `confirmHoursLimit` (por defecto 4 h). Si eso cae antes de now + 30 min, se usa el inicio del turno.
- **`reminderAt`:** `sentAt + 50 %` de la ventana, solo si la ventana es de 2 h o más.

**Respuesta:** `200` (aunque haya resultados fallidos; el detalle va por turno).

- `publicUrl` (`${APP_PUBLIC_URL}/turno/<token>`) **solo** se devuelve si se pidió `enlace`. En ese caso se marca `channels.enlace.sharedManually = true`, y el tablero lo muestra como "enlace compartido a mano", que es una evidencia más débil del origen de la respuesta.

**Errores globales:**

- `400 INVALID_BODY`: `turnIds` vacío, más de 50, `expiresAt` inválido o `message` de más de 1000 caracteres.
- `403 FORBIDDEN`: "No tienes permisos para enviar solicitudes de turno."
- `503 FEATURE_DISABLED`: `TURN_REQUESTS_ENABLED=false`. Mensaje: "El envío de solicitudes está desactivado temporalmente."

**Idempotencia y reintentos:** repetir el mismo POST sin `resend` es seguro (`deduped`). La UI puede reintentar ante un error de red sin crear duplicados. El envío real (WhatsApp y correo) es **asíncrono**: la respuesta llega en menos de 2 s aunque sean 50 turnos, y la UI consulta el estado de los canales con `GET /turn-requests`.

**Ejemplo:**

```json
POST /turnos/api/turn-requests
{ "turnIds": ["t-101", "t-102"], "channels": ["whatsapp", "correo"] }

200
{
  "results": [
    { "turnId": "t-101", "ok": true, "deduped": false,
      "request": { "id": "treq_8fK2pQ0xLmZa", "status": "enviada", "attempt": 1,
        "sentAt": "2026-12-12T14:02:11.000Z", "sentByUserName": "Ana Gómez",
        "expiresAt": "2026-12-13T07:00:00.000Z", "reminderAt": "2026-12-12T22:31:05.000Z",
        "channels": { "whatsapp": "pendiente", "correo": "pendiente" } } },
    { "turnId": "t-102", "ok": false,
      "error": { "code": "TURN_TOO_SOON", "message": "El turno empieza en menos de 15 minutos; avisa por teléfono." } }
  ],
  "summary": { "created": 1, "deduped": 0, "failed": 1 }
}
```

**Mensajes de error por turno (español, para la UI):**

| Código | Mensaje |
|---|---|
| `TURN_NOT_FOUND` | "El turno no existe o no es de tu empresa." |
| `NO_ASSIGNEE` | "El turno no tiene trabajador asignado." |
| `TURN_STARTED` | "El trabajador ya marcó entrada en este turno." |
| `TURN_TOO_SOON` | "El turno empieza en menos de 15 minutos; avisa por teléfono." |
| `ALREADY_CONFIRMED` | "El trabajador ya confirmó este turno." |
| `ALREADY_RESPONDED` | "La solicitud ya tiene respuesta. Usa Reenviar si quieres pedirla de nuevo." |
| `NO_CHANNEL` | "{nombre} no tiene teléfono ni correo válidos. Pide el enlace para compartirlo." |

#### `GET /turnos/api/turn-requests` (tablero de pendientes de respuesta)

Permiso: `canManageTurnRequests`.

Query: `status` (lista separada por comas; por defecto `enviada,rechazada,vencida`), `from` y `to` (fecha `YYYY-MM-DD` del turno; por defecto hoy − 1 y hoy + 14), `locationId?`, `limit` (por defecto 200, máximo 500).

```ts
type TurnRequestBoardItem = {
  turnId: string
  titulo: string
  fecha: string
  hora: string
  horaFin?: string
  locationNombre?: string
  assignedToUserId?: string
  assignedToUserName?: string
  estado: TurnStatus
  request: TurnRequestPublicView & { lastEvent?: TurnRequestEvent; needsAttention: boolean }
}
type TurnRequestBoardResponse = {
  items: TurnRequestBoardItem[]
  counts: Record<TurnRequestStatus, number>
  serverTime: string
}
```

- La consulta es puntual a Mongo, con un filtro y una proyección; **nunca** usa `readDatabase()`.
- `needsAttention = status ∈ {rechazada, vencida}` o que el último evento sea `respuesta_ambigua`, `remitente_no_coincide`, `ayuda` o `canal_fallido`.
- **Vencimiento perezoso:** si `status === 'enviada'` y `expiresAt <= now`, se devuelve `vencida` aunque el job aún no haya pasado (Render puede estar dormido).

Errores: `403 FORBIDDEN`, `400 INVALID_QUERY`.

#### `POST /turnos/api/turn-requests/:turnId/cancel`

- Permiso: `canManageTurnRequests`.
- Body: `{ reason?: string }` (≤ 200).
- `200 { request: TurnRequestPublicView }`.
- Solo cancela una solicitud en `enviada`. En otro caso, `409 INVALID_STATE` ("La solicitud ya no está pendiente.").
- Borra los tokens de `requestId`. Repetir la llamada sobre una solicitud ya `cancelada` devuelve `200` (idempotente).

#### `POST /turnos/api/whatsapp-turnos/turn-requests/dispatch` (interno)

- Solo acepta la cabecera `X-Ommex-Internal` (`middleware/whatsapp-access.ts:20-23`). Si no viene, `403`.
- Lo usa el servidor de respaldo para "despertar" al principal y pedirle que despache WhatsApp.
- Body vacío. Responde `202 { queued: number }`.
- Se monta dentro de `whatsappTurnosRouter`. En modo relay, esa ruta ya se reenvía sola al principal (`turnos/index.ts:90-92`).

### 5.2 Enlace público (sin sesión)

Se monta en `turnosRouter.use('/api/public/turn-requests', publicTurnRequestLimiter, publicTurnRequestsRouter)` **antes** de las rutas con `requireAuth`.

- **Límite de tasa (`express-rate-limit`, ya es dependencia):** 30 peticiones por IP cada 10 min en GET y 10 por IP cada 10 min en POST. El límite es por servidor (riesgo R7).
- **Formato del token:** `^[A-Za-z0-9_-]{43}$`. Si no cumple, se responde `404` sin consultar la base.
- **Cabeceras:** `Cache-Control: no-store`, `X-Robots-Tag: noindex` y `Referrer-Policy: no-referrer` (helmet ya la pone).

#### `GET /turnos/api/public/turn-requests/:token`

```ts
type PublicTurnRequestView = {
  status: TurnRequestStatus          // ya calculado con el vencimiento perezoso
  canRespond: boolean                // status === 'enviada' && !usedAt
  expiresAt: string
  respondedAt?: string
  decision?: 'aceptar' | 'rechazar'  // si el token ya se usó
  turno: { titulo: string; fecha: string; hora: string; horaFin?: string; sede?: string }
  persona: { nombre: string }        // SOLO el primer nombre
  empresa: { nombre: string }
}
```

**Datos mínimos (Ley 1581):** no se devuelven documento, teléfono, correo, dirección, coordenadas, novedades ni el nombre del supervisor.

| Código | `code` | Mensaje |
|---|---|---|
| 200 | | |
| 404 | `NOT_FOUND` | "El enlace no es válido. Pide a tu supervisor que te envíe uno nuevo." |
| 410 | `EXPIRED` | "Este enlace venció. Comunícate con tu supervisor." Incluye `turno` para dar contexto. |
| 410 | `CANCELLED` | "Esta solicitud fue cancelada o reemplazada por una nueva." |
| 429 | `TOO_MANY_ATTEMPTS` | "Demasiados intentos. Espera unos minutos." |

Ejemplo:

```json
GET /turnos/api/public/turn-requests/Zq3…43c
200 { "status": "enviada", "canRespond": true, "expiresAt": "2026-12-13T07:00:00.000Z",
      "turno": { "titulo": "Bodega Norte", "fecha": "2026-12-13", "hora": "11:00", "horaFin": "19:00", "sede": "Bodega Norte" },
      "persona": { "nombre": "Carlos" }, "empresa": { "nombre": "Logística Andina" } }
```

#### `POST /turnos/api/public/turn-requests/:token/respond`

```ts
type PublicRespondBody = { decision: 'aceptar' | 'rechazar'; reason?: string }   // reason obligatorio (3..500) si rechaza
type PublicRespondResponse = { status: 'aceptada' | 'rechazada'; respondedAt: string; deduped: boolean }
```

| Código | `code` | Mensaje |
|---|---|---|
| 200 | | Respuesta registrada. Si se repite la **misma** decisión con un token ya usado, `deduped:true` (doble toque o reintento sin conexión). |
| 400 | `INVALID_DECISION` | "Elige aceptar o rechazar." |
| 400 | `REASON_REQUIRED` | "Cuéntanos el motivo (mínimo 3 caracteres)." |
| 404 | `NOT_FOUND` | Igual que en el GET. |
| 409 | `ALREADY_RESPONDED` | "Ya respondiste esta solicitud ({decisión}). Si necesitas cambiarla, habla con tu supervisor." (decisión distinta, o respuesta ya dada por otra vía). |
| 410 | `EXPIRED` / `CANCELLED` | Igual que en el GET. |
| 429 | `TOO_MANY_ATTEMPTS` | Igual que en el GET. |

**Un solo uso:**

1. Se hace `findOneAndUpdate({ tokenHash, usedAt: { $exists: false } }, { $set: { usedAt, usedDecision } })`.
2. Después se llama a `applyResponse({ requestId, via: 'enlace' })`.
3. Si `applyResponse` falla por el estado (`409` o `410`), se revierte `usedAt` para no "quemar" el enlace sin efecto.

### 5.3 `PATCH /turnos/api/turns/:turnId/status` (cambia la autorización; el contrato es el mismo)

El body y la respuesta no cambian (`turns.ts:252-371`). La autorización se extrae a la función pura `canChangeTurnStatus({ actor, isManager, turn, estado })`:

| Actor | Turno | Estado pedido | Decisión |
|---|---|---|---|
| Asignado (cualquier rol) | propio | `confirmado` | ✔ Si no hay `checkIn`, la solicitud pasa a `aceptada` (`via:'app'`). Si hay `checkIn` y el actor no es gestor, `403 FORBIDDEN_STATUS` ("Tu entrada ya está registrada; la aprobación la hace tu supervisor."). |
| Asignado | propio | `rechazado` | ✔ Solo sin `checkIn`, con motivo; la solicitud pasa a `rechazada` (`via:'app'`). Con `checkIn` y sin ser gestor: `403`. |
| Operativo no gestor | propio | otro estado | ✖ `403 FORBIDDEN_STATUS`: "Solo puedes confirmar o rechazar tus turnos." **(Esto cambia: antes se permitía.)** |
| Operativo no gestor | ajeno | cualquiera | ✖ `403 NOT_ASSIGNEE`: "Solo la persona asignada puede responder este turno." **(Esto cambia.)** |
| Gestor (admin, supervisor, cargo supervisor o módulo `geolocalizacion`/`configuracion`, igual que `canApprove`, `turns.ts:303-309`) | ajeno con `checkIn` | `confirmado`/`rechazado` | ✔ Firma o no aprobación, **igual que hoy**. No toca la solicitud. |
| Gestor | ajeno sin `checkIn` | `confirmado`/`rechazado` | ✔ **Igual que hoy en el estado**, pero se registra "en nombre de": la solicitud pasa a `aceptada` o `rechazada` con `via:'supervisor'`, `onBehalf:true` y `respondedByUserId`. |
| Gestor | cualquiera | otros estados | ✔ Igual que hoy (fuera de alcance). |

- Si el estado pedido es igual al actual, no se escribe nada en la solicitud (caso de `AttendanceAdminPage.tsx:1049`).
- Los códigos `FORBIDDEN_STATUS` y `NOT_ASSIGNEE` son nuevos. Los fronts viejos ya muestran `message`.

### 5.4 Permisos por usuario (solo admin)

#### `GET /turnos/api/users/:userId/access`

- Requiere `requireRole(['admin'])` y que el usuario sea de la misma empresa. Si no, `404`.

```ts
type UserAccessView = {
  userId: string
  nombreCompleto: string
  role: UserRole
  cargo: string
  positionId?: string
  companyModules: AccessModule[]                 // enabledModules de la empresa
  base: { allowedModules: AccessModule[]; permissionLevels: Record<string, PermissionLevel> }      // sin overrides
  overrides: AccessOverrides | null
  effective: { allowedModules: AccessModule[]; permissionLevels: Record<string, PermissionLevel> } // con overrides
  enforcedProducts: { trazabilidad: ProductAccess; academia: ProductAccess }                      // §5.5
  editable: boolean
  notEditableReason?: 'TARGET_IS_ADMIN' | 'SELF'
  ignored?: AccessModule[]                       // grant de módulos que la empresa no tiene
}
type ProductAccess = { enforced: false } | { enforced: true; allowed: boolean; level: 'view' | 'edit' | 'full' }
```

#### `PUT /turnos/api/users/:userId/access`

```ts
type PutUserAccessBody = {
  grant?: AccessModule[]
  deny?: AccessModule[]
  levels?: Partial<Record<AccessModule, PermissionLevel>>
  expectedVersion?: number      // versión leída; si no coincide → 409
}
// 200 → UserAccessView (ya con los efectivos nuevos)
```

- **Todo vacío** (`grant`, `deny` y `levels` vacíos o ausentes) hace `$unset: { accessOverrides: '' }`: el usuario vuelve **exactamente** al comportamiento de su cargo. En la auditoría se registra como `access.clear`.
- **Antes de responder:**
  1. Se escribe `accessAudit`.
  2. Se llama a `invalidateAccess({ userId })` (`lib/access-cache.ts:47`).
  3. Se llama a `invalidateKlockAccess(userId)` (caché nueva).
- **Propagación:** el otro servidor ve el cambio en ≤ 15 s (TTL de su caché). Klock lo refleja en la siguiente sincronización de `GET /auth/session`, porque la `version` del hash cambia (`routes/auth.ts:240`).

| Código | `code` | Mensaje |
|---|---|---|
| 400 | `INVALID_MODULE` | "Módulo desconocido: {m}." |
| 400 | `INVALID_LEVEL` | "Nivel no válido para {m}. Usa none, view, edit o full." |
| 400 | `GRANT_DENY_CONFLICT` | "{m} no puede estar permitido y quitado a la vez." |
| 403 | `FORBIDDEN` | "Solo un administrador puede cambiar permisos." |
| 403 | `SELF_EDIT` | "No puedes cambiar tus propios permisos." |
| 404 | `NOT_FOUND` | "Usuario no encontrado." |
| 409 | `TARGET_IS_ADMIN` | "Los administradores tienen acceso total. Cambia su rol si necesitas limitarlo." |
| 409 | `VERSION_CONFLICT` | "Otro administrador cambió estos permisos. Recarga e inténtalo de nuevo." |

Ejemplo (quitar Tracer y dejar Horarios en solo lectura):

```json
PUT /turnos/api/users/u-77/access
{ "deny": ["trazabilidad"], "grant": ["academia"], "levels": { "academia": "view" }, "expectedVersion": 0 }

200 { "userId": "u-77", "role": "operativo", "overrides": { "deny": ["trazabilidad"], "grant": ["academia"],
      "levels": { "academia": "view" }, "version": 1, "updatedAt": "2026-12-12T15:10:00.000Z", "updatedByUserId": "u-1" },
      "effective": { "allowedModules": ["dashboard", "turnos-fijos", "academia"],
                     "permissionLevels": { "dashboard": "view", "turnos-fijos": "view", "academia": "view" } },
      "enforcedProducts": { "trazabilidad": { "enforced": true, "allowed": false, "level": "view" },
                            "academia": { "enforced": true, "allowed": true, "level": "view" } },
      "editable": true, "…": "…" }
```

#### `GET /turnos/api/users/:userId/access/audit?limit=20` (P2, opcional)

- Solo admin.
- `200 { items: AccessAuditDoc[] }`, ordenado por `at` descendente.

#### `PATCH /turnos/api/users/:userId` (endurecimiento del cambio de `role`)

- `role` debe estar en `rolesByCompanyType[company.tipo]` (`types.ts:7-10`). Si no, `400 INVALID_ROLE`.
- El actor no puede cambiar su propio rol: `403 SELF_ROLE` ("No puedes cambiar tu propio rol.").
- No se puede degradar al **último admin activo**: `409 LAST_ADMIN` ("No se puede quitar el rol de administrador al único administrador activo.").
- Cada cambio de rol se registra en `accessAudit` con la acción `role.update`.

#### `GET /turnos/api/auth/session` (sin cambio de contrato, con un campo aditivo)

- `user.allowedModules` y `user.permissionLevels` ya salen con los overrides aplicados.
- Campo aditivo: `user.accessOverridden?: boolean`, para que la UI muestre "permisos personalizados".
- El login (`routes/auth.ts:163-176`) devuelve lo mismo.

### 5.5 Cumplimiento en Tracer y Horarios

**`productAccess(user, companyModules, m)`** para `m ∈ {trazabilidad, academia}` (función pura en `lib/access-overrides.ts`):

- `role === 'admin'`, o no hay overrides, o `m` no aparece en `deny` ni en `levels`: `{ enforced: false }`. **Comportamiento de hoy.**
- `m ∈ deny` o `levels[m] === 'none'`: `{ enforced: true, allowed: false }`.
- En otro caso: `{ enforced: true, allowed: true, level: levels[m] }`.

`getKlockProductAccess(turnosUserId, m)` (`lib/klock-access.ts`) hace tres lecturas puntuales (usuario, empresa y cargo) con caché de 15 s por usuario. Si falla la base, devuelve `{ enforced: false }` (**falla abierta**, igual que `requireAuth`, `middleware/auth.ts:55-58`). El kill switch `KLOCK_ACCESS_ENFORCEMENT=false` hace que siempre devuelva `{ enforced: false }`.

#### `POST /trazabilidad/api/auth/exchange` (cambios aditivos)

- Después de comprobar que la empresa y el usuario están activos, para tokens que no son de root:
  - Si `allowed:false`: `403 { code: 'MODULE_DENIED', message: 'No tienes acceso a Trazabilidad. Pide acceso al administrador de tu empresa.' }`.
- La sesión creada lleva los nuevos claims opcionales firmados `uid` (userId) y `lvl` (`'view'` solo si aplica).
- Respuesta: se añade `accessLevel: 'view' | 'edit' | 'full'`, que vale `'edit'` cuando `enforced:false`.

#### Rutas protegidas de Tracer: nuevo middleware `requireModuleAccess('trazabilidad')`

- Va **después** de `enforceSessionTenant`, en `protectedRoute` (`trazabilidad/index.ts:57`).
- Aplica a sesiones `verified` que **tengan `uid`** y no sean root. Consulta `getKlockProductAccess`:
  - Si está denegado: `403 MODULE_DENIED`.
  - Si `level === 'view'` y el método no es `GET`, `HEAD` ni `OPTIONS`: `403 { code: 'READ_ONLY', message: 'Tienes acceso de solo lectura en Trazabilidad.' }`.
- **Sesiones sin `uid`** (tokens emitidos antes de este despliegue, y sesiones del flujo antiguo): pasan sin comprobar, por compatibilidad. Ver R1 y R2.
- `/api/auth/heartbeat` y `/api/auth/logout` no se tocan.

#### `POST /academia/api/auth/embed` y `POST /academia/api/auth/login`

- **`embed`:** después de `readTurnosUser` (`academia/routes/auth.ts:48`), se evalúa `getKlockProductAccess(turnosUser.id, 'academia')`.
- **`login`:** solo para usuarios vinculados (`user.externalUserId`, `:224-227`); se evalúa con `externalUserId`. Los alumnos no tienen vínculo y no cambian.
- Si está denegado: `403 { code: 'MODULE_DENIED', message: 'No tienes acceso a Horarios. Pide acceso al administrador de tu empresa.' }`. En `login`, esto se responde **después** de validar el PIN, para no revelar qué usuarios tienen acceso.
- Respuesta: se añade `accessLevel` (por defecto `'edit'`).

#### Rutas protegidas de Horarios: `academia/middleware/auth.ts` `requireAuth`

- Después de comprobar la institución, para roles que no son root:
  1. Se resuelve `externalUserId` del usuario de Horarios (caché de 15 s).
  2. Si no lo tiene: pasa sin cambios.
  3. Si lo tiene: se aplican las mismas reglas `MODULE_DENIED` y `READ_ONLY` (mensaje: "Tienes acceso de solo lectura en Horarios.").
- **No toca** las rutas `/api/auth/*` (`embed`, `login`, `member-invitations`) ni `/api/root/*` (root pasa).

---

## 6. Flujos críticos

### 6.1 Envío (uno o varios turnos)

```mermaid
sequenceDiagram
  participant UI as Klock (AttendanceAdminPage)
  participant S as Servidor que atiende (principal o respaldo)
  participant DB as Mongo
  participant P as Principal (WhatsApp)
  participant W as Trabajador
  UI->>S: POST /turnos/api/turns ×N (igual que hoy)
  UI->>S: POST /turnos/api/turn-requests {turnIds}
  S->>DB: por turno: $set request (status enviada, canales pendiente) + insert turnRequestTokens(hash)
  S-->>UI: 200 results (canales "pendiente")
  S->>S: setImmediate(dispatch correo)  [ambos servidores]
  alt S es el principal
    S->>S: setImmediate(dispatch WhatsApp)
  else S es relay
    S->>P: POST /whatsapp-turnos/turn-requests/dispatch (X-Ommex-Internal, sin esperar respuesta)
  end
  P->>DB: reclama canal whatsapp (pendiente→enviando)
  P->>W: botones [Acepto][No puedo][Ayuda] (ids treq:<rid>:si|no|ayuda) + enlace
  P->>DB: whatsapp=enviado, waMessageId, waTo
  S->>W: correo Brevo con botón "Responder" (enlace)
  loop cada 10 s mientras haya canales pendientes (máx. 2 min)
    UI->>S: GET /turn-requests?status=enviada
  end
```

**Estados en la UI (`AttendanceAdminPage`, después de crear):**

| Estado | Qué ve el usuario |
|---|---|
| Cargando | Spinner "Enviando solicitudes…". El botón queda deshabilitado. |
| Resultado | Resumen: "8 enviadas · 1 ya tenía solicitud · 1 sin teléfono ni correo". Lista expandible de errores con sus mensajes de §5.1. |
| Canales | Insignia por turno: `WhatsApp: pendiente → enviado / falló`, `Correo: …`. |
| Sin conexión | Los turnos se crean como hoy (si falla, error). Si la creación funcionó pero `POST /turn-requests` falla por red: "Los turnos se crearon, pero no se pudieron enviar las solicitudes. Reintentar". El reintento es seguro porque es idempotente. |
| Backend viejo (`404 NOT_FOUND`) | Se usa el bucle antiguo `send-turn-confirmation`, con el aviso "Se usó el envío anterior (sin seguimiento de respuesta)". |

**Mensajes:**

- **WhatsApp.**
  - Usa el **texto** de la plantilla `turno_confirmacion` de la empresa (o `message` si se editó), con un placeholder nuevo `{respuesta}` que es el enlace público. Si la plantilla no lo trae, se añade al final: `\n\nResponde aquí: {respuesta}`. `{link}` sigue siendo el enlace de la app (`routes/whatsapp-turnos.ts:36-37`).
  - Botones **fijos**: `Acepto` / `No puedo` / `Necesito ayuda`. No usa las opciones configurables, porque el id del botón debe llevar el id de la solicitud.
  - Si los botones nativos fallan, se envía texto con "Responde 1 para aceptar o 2 si no puedes", igual que el respaldo actual (`lib/whatsapp-templates.ts:136-141`).
- **Correo** (`defineTemplate`, categorías nuevas `turnos.turn-request` y `turnos.turn-request-update`):
  - Asunto: "Turno del {fecha} en {sede}: confirma tu asistencia".
  - Contenido: saludo con el primer nombre, fecha, hora, sede, el botón "Responder" (enlace) y la fecha límite.
  - `idempotencyKey = treq-<rid>-<attempt>-<tipo>`.

**Reintentos del despacho** (`jobs/turnRequests.ts`, cada 60 s):

- WhatsApp: hasta 3 intentos con 1, 5 y 15 min de espera. Después, `fallido` y evento `canal_fallido`.
- Correo: los mismos 3 intentos. Solo cuentan los errores `retryable` (`core/email/types.ts:55`); con `config` o `permanent`, `fallido` de inmediato.
- **Reclamo atómico:** `findOneAndUpdate` de `pendiente` a `enviando`, o de `enviando` con `claimedAt` de hace más de 2 min (reclamo caducado). Así los dos servidores no envían dos veces el mismo correo.
- WhatsApp: como máximo 20 por pasada, con 2 s entre mensajes (igual que `sendTurnReminders.ts:27-28`), y una bandera `running` para que no se solapen pasadas.

### 6.2 Respuesta por enlace (página pública `/turno/:token`)

```mermaid
sequenceDiagram
  participant W as Trabajador (Safari/Chrome móvil)
  participant K as Klock /turno/:token
  participant S as Backend
  W->>K: abre enlace
  K->>S: GET /public/turn-requests/:token
  S-->>K: 200 {turno, canRespond}
  W->>K: Acepto  |  No puedo + motivo
  K->>S: POST /public/.../respond {decision, reason}
  S->>S: marcar token usado (atómico) → applyResponse(via 'enlace')
  S-->>K: 200 {status}
  S->>S: si rechazada: supervisorNotice=pendiente → job/correo al supervisor
```

| Estado de la página | Contenido |
|---|---|
| Cargando | Esqueleto con "Cargando tu turno…". |
| Lista para responder | Tarjeta con fecha, hora, sede y empresa. Botones grandes "Acepto" y "No puedo asistir"; este último abre un campo de motivo obligatorio. Muestra la fecha límite. |
| Enviando | Botones deshabilitados y spinner. |
| Éxito | "¡Listo! Registramos que **asistirás**" o "…que **no puedes asistir**". Debajo, enlace a "Abrir Klock" (`/login`). |
| Ya respondida (`canRespond:false` + `decision`) | "Ya respondiste: {decisión}." |
| Vencida o cancelada (`410`) | El texto de §5.2 y "Comunícate con tu supervisor". |
| No válida (`404`) | Mensaje de §5.2. |
| Sin conexión | "Sin conexión. Tu respuesta **no** se ha enviado." Conserva la decisión y el motivo en memoria, ofrece "Reintentar" y reintenta una vez sola con el evento `online`. Si el servidor ya la había recibido, el reintento devuelve `200 deduped`. |
| Servidor despertando (error de red tras el reintento de `apiRequest`) | "El servidor está iniciando, intenta de nuevo en unos segundos." |

La página lleva `<meta name="referrer" content="no-referrer">` y `<meta name="robots" content="noindex">`, no requiere sesión y no guarda el token en `localStorage`.

### 6.3 Respuesta por WhatsApp (en `persistInbound`, solo en el principal)

`persistInbound` (`lib/whatsapp-turnos.ts:32-65`) sigue insertando el mensaje como hoy y, además, guarda `quotedId` y `senderPhone`. Después llama a `handleTurnRequestInbound(msg, companyId, docId)` dentro de un `try/catch` que nunca lanza.

**Remitente:**

- Si `remoteJid` termina en `@s.whatsapp.net`, se usan sus dígitos.
- Si termina en `@lid`, se usa `key.remoteJidAlt` cuando es `@s.whatsapp.net` (Baileys 7.1.0, `lib/Types/Message.d.ts:19`).
- En cualquier otro caso, `null`.

**Emparejamiento**, con la primera regla que aplique:

| # | Regla | Condición | Verificación del remitente |
|---|---|---|---|
| 1 | Botón | `selectedRowId` cumple `^treq:(treq_[A-Za-z0-9]{12}):(si\|no\|ayuda)$`; se busca el turno por `request.id` (y `companyId` si no es null) | Si `senderPhone` no es null y no coincide con `request.waTo`: `remitente_no_coincide`, sin cambios. Si es null (`@lid` sin alternativa), se acepta con `note:'remitente no verificado'`, porque el id de la solicitud solo viaja en el mensaje enviado a ese número. |
| 2 | Mensaje citado | `extendedTextMessage.contextInfo.stanzaId` = `request.waMessageId`, y el texto se reconoce como sí, no o ayuda | Igual que la regla 1. |
| 3 | Única pendiente del número | `senderPhone` no es null; el texto (o un id antiguo `turno_confirmacion:confirmo\|no_puedo` o `custom:*:…`) se reconoce; hay **exactamente una** solicitud `enviada` con `request.waTo = senderPhone` en la empresa | Implícita, porque se busca por teléfono. |

**Texto reconocido** (sin tildes y en minúsculas):

- Sí: `1`, `si`, `acepto`, `confirmo`, `ok`, `listo`.
- No: `2`, `no`, `no puedo`.
- Ayuda: `3`, `ayuda`.

Cualquier otro texto no se considera una respuesta.

**Resultado:**

- `si` → `applyResponse(aceptar, via 'whatsapp')` y respuesta corta al trabajador: "✅ Registramos que asistirás a tu turno del {fecha} {hora}."
- `no` → `rechazar` con `reason = 'Indicó por WhatsApp que no puede asistir.'` y respuesta: "Registramos que no puedes asistir. Si quieres, responde a este mensaje con el motivo." (P2: el siguiente texto del mismo número en las 2 h siguientes se añade como motivo.)
- `ayuda` → evento `ayuda` y aviso por correo al supervisor. La solicitud no cambia de estado.
- **Ambigua** (regla 3 con dos o más pendientes): **no cambia nada**. Se añade el evento `respuesta_ambigua` en cada candidata (aparecen en el tablero con `needsAttention`) y se responde: "Tienes varias solicitudes pendientes. Usa los botones del mensaje o el enlace de cada turno."
- **Duplicado** (Baileys reentrega el mensaje, o el trabajador pulsa dos veces): la actualización condicional (`request.status:'enviada'`) no encuentra el documento. Se marca `duplicada` y no se reenvía la confirmación.
- Sin coincidencia: solo se guarda el mensaje, como hoy.

### 6.4 Respuesta desde la app (sesión de Klock)

Los botones que ya existen en `TurnAssignmentsPage.tsx:902-911` llaman a `PATCH /turns/:id/status`. El backend aplica la tabla de §5.3 y sincroniza la solicitud.

| Situación | Qué ve el usuario |
|---|---|
| Solicitud `enviada` | El empleado ve, además, "Responde antes de {expiresAt}". |
| `403 NOT_ASSIGNEE` o `FORBIDDEN_STATUS` | Se muestra el `message` (ya ocurre). |
| Sin conexión | Como hoy: error "Sin conexión…". No se encola. |

### 6.5 Vencimiento, recordatorio y aviso al supervisor (job)

`jobs/turnRequests.ts`:

- **`runTurnRequestJobs()`**, cada 60 s en **ambos** servidores:
  1. **Vencer.** Busca `{ 'request.status': 'enviada', 'request.expiresAt': { $lte: nowIso } }` (máx. 100). Cada documento se actualiza con un filtro condicional sobre el estado: `vencida`, evento, `supervisorNotice.status = 'pendiente'`. Se borran sus tokens, aunque el TTL también los quitaría.
  2. **Aviso al supervisor.** Reclama `supervisorNotice` en `pendiente` y envía un correo a `sentByUserId` (si su correo es válido) en los casos `rechazada`, `vencida` y `ayuda`. `aceptada` no genera correo: solo se ve en el tablero.
  3. **Despachar correo.** Canales `correo` en `pendiente` con `nextAttemptAt <= now`.
- **`runTurnRequestWhatsAppJobs()`**, cada 60 s **solo si `!isWhatsAppRelay()`**:
  1. **Despachar WhatsApp.** Canales `whatsapp` en `pendiente`.
  2. **Recordatorio.** `{ status: 'enviada', reminderAt <= now, reminderSentAt: { $exists: false } }`. Se reenvían los botones con el mismo id de solicitud y el texto "⏰ Recordatorio: aún no respondes tu turno del {fecha}…", más un correo de recordatorio. Se marca `reminderSentAt` aunque falle uno de los canales, para enviar como máximo un recordatorio.
- **Sesión de WhatsApp que se usa:** la de `sentByUserId` si está `open`; si no, la de la empresa (igual que `sendTurnReminders.ts:110-114`); si ninguna, se reintenta más tarde.
- El job existente de recordatorio de inicio de turno (`sendTurnReminders`) no cambia.

---

## 7. Seguridad, permisos y datos personales

### 7.1 Token del enlace

- `token = base64url(HMAC-SHA256(K, 'treq:v1:' + requestId + ':' + attempt))`, con 43 caracteres y 256 bits.
- `K = HKDF(JWT_SECRET, info='klock-turn-request-link')`, mediante un helper nuevo en `core/config.ts` junto a `getInternalServiceKey()`. Los dos servidores comparten `JWT_SECRET` (requisito que ya existe).
- **En la base solo se guarda `sha256(token)`.** El despacho regenera el token desde `requestId` para armar el enlace. Así se puede enviar en segundo plano sin guardar el token en claro (ADR 0005).
- **Un uso** (`usedAt` atómico), **caduca** (`expiresAt` + TTL) y **se revoca** al cancelar o reenviar (se borran los documentos de `requestId`; además, el estado de la solicitud ya no es `enviada`).
- **Límite de tasa por IP** (§5.2). Tokens con formato inválido: `404` sin consultar la base.
- **Rotación de `JWT_SECRET`:** invalida los enlaces vigentes, que es aceptable. La ruta pública siempre valida contra el hash guardado.

### 7.2 Permisos

- Las solicitudes solo se gestionan con `canManageTurnRequests` y **siempre** se filtran por la empresa del JWT. `GET /turn-requests` no acepta `companyId`.
- El tablero y el envío nunca exponen el token. `publicUrl` solo se devuelve cuando se pide `enlace`, y queda marcado.
- Los overrides solo los edita un admin. No se pueden editar los propios (`SELF_EDIT`) ni los de otros admins (`TARGET_IS_ADMIN`), así que **nadie puede escalarse a sí mismo** y los overrides **nunca pueden dejar a una empresa sin admin**. El rol se protege aparte (`LAST_ADMIN` y `SELF_ROLE`).
- **N1:** `send-turn-confirmation` y `turn-template` exigen `turn.companyId === req.authUser.companyId`, salvo en llamadas internas o de root. Si no coincide, `404`.

### 7.3 Cumplimiento en los productos (límites conocidos)

- **R1, crítico:** con `TRAZABILIDAD_LEGACY_SESSION=true` cualquiera puede obtener una sesión del flujo antiguo enviando solo un `companyId` (`trazabilidad/routes/auth.ts:103-121`). Por eso, **mientras siga encendido, un `deny` de trazabilidad no es una barrera de seguridad**, aunque sí cierra el acceso en el uso normal desde Klock.
  - **Mitigación en esta iteración:** Tracer deja de volver al flujo antiguo ante `403 MODULE_DENIED` (tarea U9).
  - **Recomendación:** revisar en los logs `"[trazabilidad] sesión legacy sin turnosToken"` y, si no hay uso legítimo, poner `TRAZABILIDAD_LEGACY_SESSION=false` en los dos servidores **en la tanda siguiente**.
- **R2:** los tokens de Tracer emitidos antes del despliegue no llevan `uid` y pasan sin comprobar hasta que caducan (máximo 7 días, `trazabilidad/lib/auth.ts:57-60`). En la práctica, cada pestaña nueva de Klock vuelve a canjear el token.
- **Horarios:** los tokens de academia duran 8 h. La comprobación en `requireAuth` hace que un `deny` o un `view` se apliquen en ≤ 15 s sin esperar a que el token caduque.

### 7.4 Datos personales (Ley 1581/2012) y trazabilidad laboral (Ley 1010/2006)

- **Página pública y correo:** solo primer nombre, fecha, hora, nombre de la sede y nombre de la empresa. Sin documento, teléfono, coordenadas ni novedades.
- **WhatsApp:** usa la plantilla que la empresa ya envía hoy. No añade datos nuevos.
- Cada transición deja `events[]` con fecha, vía y autor (`byUserId` o `onBehalf`). El silencio queda como `vencida`, nunca como aceptación. **No hay acciones automáticas** sobre el turno al vencer: no se reasigna ni se rechaza.
- No se toca la biometría.
- Los logs no imprimen teléfonos ni correos completos (usar `maskEmail`, `core/email/errors.ts`, y para teléfonos los últimos 4 dígitos).

---

## 8. Riesgos y mitigaciones

| Id | Riesgo | Mitigación acotada |
|---|---|---|
| R1 | Flujo antiguo de Tracer que salta el `deny` | U9 (no volver al flujo antiguo ante `MODULE_DENIED`) y apagar `TRAZABILIDAD_LEGACY_SESSION` en la tanda siguiente (§7.3). |
| R2 | Tokens de Tracer sin `uid` hasta 7 días | Aceptado. Se documenta y el kill switch se mantiene. |
| R3 | Los botones nativos (`quick_reply`) no se ven en algunos clientes de WhatsApp | Respaldo con texto numerado (que ya existe) más enlace en el mensaje más correo. La regla 3 interpreta "1" o "2". |
| R4 | Baileys no oficial: bloqueos por ráfagas | Máximo 20 por pasada, 2 s entre mensajes, un solo recordatorio y respuestas automáticas cortas solo cuando hay una respuesta. Evaluar Cloud API (fuera de alcance). |
| R5 | Render Free se duerme y los jobs no corren | Vencimiento perezoso en las lecturas. El POST desde el respaldo despierta al principal. Tracer ya hace un heartbeat que mantiene vivo el backend mientras está abierto. |
| R6 | `readDatabase()` completo en `/status`, `assign`, etc. | El código nuevo usa consultas puntuales. No se refactoriza lo viejo en esta tanda. |
| R7 | El límite de tasa es por servidor (en memoria) | Aceptado: duplica el cupo. El token de 256 bits hace inviable la fuerza bruta. |
| R8 | Escrituras perdidas (`updateTurn` con `$set` completo) | `updateTurn` excluye `request`, y la solicitud solo se modifica con actualizaciones condicionales (`'request.id': rid, 'request.status': 'enviada'`). Al cambiar `estado`, se filtra además por el `estado` leído y, si no coincide, se reintenta una vez. |
| R9 | Correo en spam (Brevo sin dominio, ADR 0004) | El correo es respaldo: el enlace también va por WhatsApp. El tablero muestra quién no respondió. |
| R10 | Un nivel `view` en Tracer descarta trabajo encolado sin conexión (N6) | Tracer bloquea las escrituras en el cliente antes de encolar, con un mensaje claro y un aviso de "Solo lectura". |
| R11 | Cerrar `/status` rompe flujos que no se vieron | Solo se cierran dos cosas que ninguna UI en producción usa: un operativo sobre un turno ajeno, y estados arbitrarios sobre el propio. La matriz de pruebas de §11 cubre todas las llamadas encontradas en Klock (`TurnAssignmentsPage.tsx:512`, `AttendanceAdminPage.tsx:1049`). |
| R12 | Desfase horario de `confirmedDeadline` (5 h) | `expiresAt` y `reminderAt` se calculan con `zonedTimeToMs`. No se toca `confirmedDeadline` (fuera de alcance; anotado). |
| R13 | Los overrides se ignoran si se revierte el backend | Revertir deja a los usuarios con los permisos de su cargo, así que un `deny` dejaría de aplicarse. Avisar al dueño antes de revertir. |

---

## 9. Compatibilidad, despliegue y migración

- **Sin migración de datos.** Todos los campos son opcionales: `Turn.request`, `User.accessOverrides`, las colecciones nuevas y los campos nuevos de los mensajes entrantes. Los documentos viejos se comportan igual.
- **Usuarios sin overrides:** `resolveAllowedModules`, `resolvePermissionLevels`, el exchange de Tracer y el embed/login de Horarios devuelven **exactamente** lo mismo que hoy. Se cubre con una prueba de "foto": una matriz de roles × cargo × módulos de empresa comparada antes y después.
- **Frontends viejos:** ignoran `request`, `accessLevel` y `accessOverridden`. El único cambio de comportamiento visible es el `403` de `/status` en los casos de §5.3, que ninguna pantalla actual usa.
- **Kill switches** (variables de entorno, por defecto encendidas):
  - `TURN_REQUESTS_ENABLED`: si es `false`, las rutas de solicitudes responden `503 FEATURE_DISABLED` y los jobs no actúan. Klock vuelve al envío anterior.
  - `KLOCK_ACCESS_ENFORCEMENT`: si es `false`, Tracer y Horarios no comprueban overrides. Los overrides siguen aplicándose a los módulos de Klock.
- **`API_LEVEL`** (`app.ts:74`) pasa de 2 a 3. Klock sube `MIN_API_LEVEL` a 3 (`src/lib/backend-failover.ts:50`), así que solo usará servidores con este código. Tracer y Horarios **no** lo suben: sus cambios son tolerantes.
- **Orden de despliegue:**
  1. Backend en el **principal** y en el **respaldo** (`WHATSAPP_ROLE=relay`), con los mismos `JWT_SECRET` y `AUTH_TOKEN_SECRET`. Comprobar `GET /health` → `apiLevel: 3` en los dos.
  2. Klock (Vercel).
  3. Tracer.
  4. Horarios.
- **Rollback:** primero el kill switch. Si hace falta revertir el código, los datos nuevos quedan inertes (ver R13).
- **Variables:** no hay obligatorias nuevas. `APP_PUBLIC_URL` (que ya existe, `render.yaml:83`) debe apuntar a Klock en **los dos** servidores, porque con ella se arma el enlace. Si falta, la creación responde `NO_CHANNEL` para `enlace` y los mensajes salen sin enlace (los botones siguen funcionando).

---

## 10. Plan de trabajo en dos carriles

### 10.1 Orden y entregas entre carriles

```mermaid
gantt
  dateFormat  HH:mm
  axisFormat  %H:%M
  section backend-dev (día 1)
  B1 tipos + B2 overrides + B3 klock-access     :b1, 08:00, 2h
  B4 users/access + auditoría + role guard       :b4, after b1, 1.5h
  B5 /status + sincronización + updateTurn       :b5, after b4, 1.5h
  B6 turn-requests lib + tokens + rutas + correo :b6, after b5, 3h
  section backend-dev (día 2)
  B7 jobs + despacho WhatsApp + kick relay       :b7, 08:00, 2.5h
  B8 inbound WhatsApp                            :b8, after b7, 2h
  B9 Tracer exchange + middleware                :b9, after b8, 1.5h
  B10 Horarios embed/login/requireAuth           :b10, after b9, 1h
  B11 N1 + H10 + API_LEVEL + índices + QA        :b11, after b10, 1h
  section fullstack-ui (día 1)
  U1 tipos + api + 404                           :u1, 08:00, 1h
  U2 UserAccessModal (mock → real tras B4)       :u2, after u1, 3h
  U3 página pública /turno/:token                :u3, after u2, 2.5h
  section fullstack-ui (día 2)
  U4 envío masivo en AttendanceAdminPage         :u4, 08:00, 2h
  U5 tablero Solicitudes + insignias             :u5, after u4, 3h
  U6 empleado: fecha límite + mensajes 403       :u6, after u5, 0.5h
  U9 Tracer mínimo                               :u9, after u6, 1h
  U10 Horarios mínimo                            :u10, after u9, 1h
```

| Entrega | De → a | Cuándo | Contenido |
|---|---|---|---|
| E0 | architect → ambos | ya | Este documento: contratos de §5 congelados y tipos de §4. |
| E1 | backend → UI | día 1, aprox. 11:30 | `GET/PUT /users/:id/access` desplegado en preview o local, más un ejemplo real de `UserAccessView`. |
| E2 | backend → UI | día 1, final | `POST/GET /turn-requests`, `cancel` y endpoints públicos funcionando con correo (`EMAIL_PROVIDER=console` en local). |
| E3 | backend → UI | día 2, aprox. 13:00 | `exchange`, `embed` y `login` devolviendo `accessLevel`, y códigos `MODULE_DENIED` y `READ_ONLY` activos. |
| E4 | UI → backend | día 2 | Lista de mensajes que la UI muestra por código (para alinear textos) y pruebas manuales en iPhone y Android. |

**Regla para no pisarse:** backend-dev solo toca `back/backend/**`. fullstack-ui solo toca `Asignacion-register/**`, `micro-ommex_traser/**` y `academia-product/**`. Los tipos de §4 y §5 se copian en el frontend (`src/lib/api.ts`). No hay paquete compartido.

### 10.2 Carril backend-dev (`/home/user/back/backend`)

| Tarea | Archivos | Detalle |
|---|---|---|
| **B1** Tipos | `src/domains/turnos/types.ts`, `src/core/email/types.ts` | Tipos de §4.1 y §4.2; `Turn.request?`; `User.accessOverrides?`; `EmailCategory` + `'turnos.turn-request' \| 'turnos.turn-request-update'`. |
| **B2** Overrides | **nuevo** `src/domains/turnos/lib/access-overrides.ts` (+ `.test.ts`); `src/domains/turnos/lib/access.ts` | `validateOverrides`, `applyOverrides`, `productAccess` (puras). En `resolveAllowedModules` y `resolvePermissionLevels`, aplicar los overrides solo si `role !== 'admin'` y existen. **Prueba de foto** de compatibilidad. |
| **B3** Acceso para productos | **nuevo** `src/domains/turnos/lib/klock-access.ts` (+ test) | `getKlockProductAccess(userId, m)` con caché de 15 s, `invalidateKlockAccess`, falla abierta y kill switch `KLOCK_ACCESS_ENFORCEMENT`. |
| **B4** Endpoints de permisos | `src/domains/turnos/routes/users.ts`; `src/domains/turnos/lib/user-admin.ts` (+ test); `src/domains/turnos/routes/auth.ts` (`accessOverridden`) | `GET/PUT /:userId/access` (las rutas van **antes** de `/:userId`), auditoría, `expectedVersion` e invalidación de cachés. Guardas de rol en `PATCH /:userId` (`INVALID_ROLE`, `SELF_ROLE`, `LAST_ADMIN`), con una función pura `checkRoleChange`. |
| **B5** `/status` | `src/domains/turnos/routes/turns.ts`; `src/domains/turnos/lib/database.ts` | `canChangeTurnStatus` (pura, en `lib/turn-requests.ts`) y sincronización con `applyResponse`. `updateTurn` excluye `request`. En `PATCH /:turnId` (cambio de fecha u hora), `reassign` y `DELETE`, cancelar la solicitud o borrar los tokens. **H10:** `assign` guarda `assignedToUserName`. |
| **B6** Solicitudes | **nuevos** `src/domains/turnos/lib/turn-requests.ts` (+ test), `src/domains/turnos/lib/turn-request-token.ts` (+ test), `src/domains/turnos/routes/turn-requests.ts`, `src/domains/turnos/routes/public-turn-requests.ts` (+ `.http.test.ts`), `src/domains/turnos/lib/email-templates/turn-request.ts`; `src/core/config.ts` (derivación de la clave); `src/domains/turnos/index.ts` (montaje + limitador + `TURN_REQUESTS_ENABLED`) | Máquina de estados de §3 (`createRequest`, `applyResponse`, `cancelRequest`, `expireDue`, `computeExpiry` con `zonedTimeToMs`). Rutas de §5.1 y §5.2. Despacho de correo inmediato con `setImmediate`. |
| **B7** Jobs y WhatsApp saliente | **nuevos** `src/domains/turnos/jobs/turnRequests.ts` (+ test de reclamo y backoff), `src/domains/turnos/lib/turn-request-notify.ts`; `src/domains/turnos/lib/whatsapp-templates.ts` (parámetro opcional `buttons` / `extraVars` en `sendTemplate`, sin cambiar a quien ya lo llama); `src/domains/turnos/routes/whatsapp-turnos.ts` (ruta interna de despacho); `src/domains/turnos/index.ts` (programación: vencer, avisar y correo en los dos servidores; WhatsApp y recordatorio solo si `!isWhatsAppRelay()`) | Reclamo atómico, backoff de 1, 5 y 15 min, máximo 20 por pasada. "Kick" al principal desde el relay con `fetch` sin esperar respuesta, con `X-Ommex-Internal` (`getInternalServiceKey`). |
| **B8** WhatsApp entrante | `src/domains/turnos/lib/whatsapp-turnos.ts` (`persistInbound`: `quotedId`, `senderPhone` y llamada al emparejador); **nuevo** `src/domains/turnos/lib/turn-request-inbound.ts` (+ test con casos de botón, citado, única pendiente, ambigua, `@lid` con y sin alternativa, duplicado y textos) | Reglas de §6.3 y respuestas automáticas cortas. |
| **B9** Tracer | `src/domains/trazabilidad/lib/auth.ts` (claims `uid` y `lvl`, rehidratación); `src/domains/trazabilidad/routes/auth.ts` (exchange); **nuevo** `src/domains/trazabilidad/middleware/requireModuleAccess.ts` (+ test); `src/domains/trazabilidad/index.ts` (`protectedRoute`) | §5.5. |
| **B10** Horarios | `src/domains/academia/routes/auth.ts` (embed y login); `src/domains/academia/middleware/auth.ts` (`requireAuth`); **nuevo** `src/domains/academia/lib/klock-link-access.ts` (de `externalUserId` al acceso, con caché; + test) | §5.5. |
| **B11** Cierre | `src/domains/turnos/routes/whatsapp-turnos.ts` (N1); `src/domains/turnos/lib/mongodb.ts` (índices de §4.4); `src/app.ts` (`API_LEVEL = 3`); `src/domains/turnos/lib/openapi.ts` (opcional); `.env.example` (`TURN_REQUESTS_ENABLED` y `KLOCK_ACCESS_ENFORCEMENT` comentadas) | `npm test` y `npx tsc --noEmit -p .` en verde. |

### 10.3 Carril fullstack-ui

**Klock (`/home/user/Asignacion-register/src`):**

| Tarea | Archivos | Detalle |
|---|---|---|
| **U1** API | `lib/api.ts`, `lib/auth-storage.ts`, `lib/backend-failover.ts` | Tipos de §5, más `'no_aprobado'` en `TurnResponse.estado`. `permissionLevels` pasa a `Record<string, 'none'\|'view'\|'edit'\|'full'>`. Helper `isNotDeployed(err)` (404 `NOT_FOUND`) con el mensaje "Esta función aún no está disponible en el servidor…". `MIN_API_LEVEL = 3`. Sin cambios en `apiRequest` salvo exponer `code` en el error (hoy solo `status`, `api.ts:452-454`). |
| **U2** Matriz de permisos | **nuevo** `components/UserAccessModal.tsx`; `pages/AttendanceAdminPage.tsx` (botón "Permisos" junto a "Editar", `:1633-1636`, solo admin y no para otros admins ni para uno mismo, más el montaje del modal) | Filas: los módulos de `companyModules` que estén en `assignableFeatures` (`lib/access.ts:69-80`), con **Trazabilidad** y **Horarios** primero. Columnas: "Acceso" (Según cargo (Sí/No) · Permitir · Quitar) y "Nivel" (Según cargo (x) · Ver · Editar · Total). Vista previa de lo efectivo con la respuesta del PUT. Botón "Restablecer a lo del cargo" (PUT vacío). Estados: cargando, error, `VERSION_CONFLICT` (recargar) y sin conexión (deshabilitar Guardar). |
| **U3** Página pública | **nuevo** `pages/TurnRequestPublicPage.tsx` (+ CSS); `router.tsx` (ruta `/turno/:token` fuera de `RequireAuth` y de `DashboardLayout`) | Estados de §6.2, móvil primero (botones de al menos 48 px y `env(safe-area-inset-bottom)`), metas `no-referrer` y `noindex`. Usa `apiRequest` sin token. Un `401` no cierra sesión porque no hay sesión. |
| **U4** Envío masivo | `pages/AttendanceAdminPage.tsx` (`:866-884`) | Reemplaza el bucle por `POST /turn-requests` con todos los `turnId` creados. Respaldo con el bucle viejo si `isNotDeployed` o `503 FEATURE_DISABLED`. Resumen y lista de errores. Casilla "Copiar enlaces para compartir" (canal `enlace`), que muestra los enlaces una sola vez. |
| **U5** Tablero e insignias | **nuevos** `components/TurnRequestsBoard.tsx`, `components/TurnRequestBadge.tsx`; `pages/TurnAssignmentsPage.tsx` (pestaña "Solicitudes" en la vista de gestión con `PageTabs`, más la insignia en las filas de turnos) | Contadores por estado y filtros. Acciones Reenviar (`resend:true`), Cancelar y Reasignar (abre el modal que ya existe, `:534`). Consulta cada 30 s con la pestaña visible y cada 10 s mientras haya canales pendientes. `needsAttention` resaltado. Estados vacío ("No hay solicitudes pendientes 🎉"), error y sin conexión (muestra la última copia y un aviso). Las insignias dicen "Confirmado por supervisor" cuando `onBehalf`. |
| **U6** Empleado | `pages/TurnAssignmentsPage.tsx` (`:896-913`) | "Responde antes de {expiresAt}" si `request.status==='enviada'`. Muestra el `message` de los `403` nuevos (ya lo hace `setError`). |

**Tracer (`/home/user/micro-ommex_traser/src`), lo mínimo:**

| Tarea | Archivos | Detalle |
|---|---|---|
| **U9** | `lib/auth.ts`, `lib/api.ts`, un componente de aviso (p. ej. `components/AccessBanner.tsx`) y su montaje en el layout raíz | `exchangeHostToken`: ante `403` con `code === 'MODULE_DENIED'` devuelve `'denied'`, y `ensureSession` **no** vuelve a `/auth/session`. Emite el evento `tracer:access-denied` y muestra una pantalla de bloqueo con el mensaje. Guarda `accessLevel` de la respuesta (`sessionStorage`, junto al token). En `apiRequest`: si `accessLevel === 'view'` y el método no es GET, lanza `Error('Tienes acceso de solo lectura en Trazabilidad.')` **antes** de encolar. Aviso fijo "Solo lectura". |

**Horarios (`/home/user/academia-product/src`), lo mínimo:**

| Tarea | Archivos | Detalle |
|---|---|---|
| **U10** | `lib/api.ts` (tipo `EmbedLoginResponse.accessLevel` y bloqueo de no-GET en `view`), `lib/auth-storage.ts` (guardar `accessLevel`), `layouts/RequireAuth.tsx` y `pages/LoginPage.tsx` (guardar `accessLevel`; el `403 MODULE_DENIED` ya se muestra como `embedError`), aviso de "Solo lectura" en el layout | Ante un `403 READ_ONLY` del servidor, se muestra el mensaje. |

### 10.4 Fuera de esta iteración

- Turno abierto a varios (O11), notificar permutas (H8/O12), alcance por sede (O13), Web Push (O15) y plantillas de permisos (O10).
- Exigir `permissionLevels` en los endpoints de Klock (H11 general).
- Ajustes de Tracer por usuario (H12).
- Comprobar que la empresa tenga el módulo en el exchange de Tracer o en el embed de Horarios cuando el usuario **no** tiene overrides.
- Apagar `TRAZABILIDAD_LEGACY_SESSION` (siguiente tanda, R1).
- Corregir la zona horaria de `confirmedDeadline` (R12).
- Refactorizar `readDatabase()`.
- Cloud API de WhatsApp.
- Motivo de rechazo por texto libre en WhatsApp (P2 de §6.3).
- Endpoint de historial de auditoría (P2).

---

## 11. Plan de pruebas

**Automáticas (backend, `node:test`, `npm test`):**

1. `access-overrides.test.ts`:
   - Prueba de foto: para admin, supervisor y operativo; con y sin cargo; con y sin permisos del cargo; empresa y academia; con y sin `trazabilidad` en la empresa. **Sin overrides, la salida es idéntica** a la de la versión anterior (copiar las funciones actuales como "oráculo" en el test).
   - `deny` de trazabilidad la quita. `grant` fuera de la empresa se ignora. `levels:none` quita el módulo. Admin ignora los overrides. Conflicto entre `grant` y `deny` da 400.
   - `productAccess` en sus tres ramas.
2. `user-admin.test.ts` (ampliado): `checkRoleChange` (propio rol, último admin, rol inválido) y reglas de `PUT /access` (admin destino, uno mismo).
3. `turn-requests.test.ts`:
   - Todas las transiciones de §3, incluidas las prohibidas.
   - `applyResponse` idempotente (`deduped`).
   - Efecto en `estado`.
   - `canChangeTurnStatus` con toda la tabla de §5.3.
   - `computeExpiry` con Bogotá (incluida la medianoche) y los bordes de 15 y 30 min.
4. `turn-request-token.test.ts`: formato de 43 caracteres, determinismo por `rid` y `attempt`, el hash no coincide con el token, y los tokens cambian entre intentos.
5. `public-turn-requests.http.test.ts` (patrón de `admin-email.http.test.ts`, con el repositorio de datos inyectado o una implementación en memoria):
   - Formato inválido da 404 sin tocar la base.
   - Vencido da 410. Cancelado da 410.
   - Primer POST 200; repetir la misma decisión da 200 `deduped`; otra decisión da 409.
   - Rechazo sin motivo da 400.
   - El límite de tasa devuelve 429.
6. `turn-request-inbound.test.ts`: botón válido, botón de otro número, `@lid` con `remoteJidAlt`, `@lid` sin alternativa (aceptado y marcado), citado, única pendiente, dos pendientes (ambigua, sin cambios), texto no reconocido e id antiguo `turno_confirmacion:confirmo`.
7. `turnRequests` job: reclamo (dos llamadas concurrentes envían una sola vez), backoff, máximo de intentos, vencimiento condicional y aviso al supervisor una sola vez.
8. `requireModuleAccess.test.ts`: GET pasa con `view`; POST con `view` da 403 `READ_ONLY`; `deny` da 403; sin `uid` pasa; root pasa; con el kill switch pasa todo.
9. Exchange de Tracer y embed/login de Horarios: `MODULE_DENIED` y `accessLevel`. En login, el `MODULE_DENIED` solo aparece con el PIN correcto.
10. `npx tsc --noEmit -p .` sin errores. Ninguna de las 295 pruebas actuales se rompe.

**Manuales (QA antes de dar por terminado):** iPhone con Safari y Android con Chrome, con red real.

1. Crear 3 turnos, enviar las solicitudes y recibir WhatsApp y correo.
2. Aceptar desde el botón de WhatsApp. Rechazar desde el enlace con motivo. Dejar vencer la tercera con un `expiresAt` corto.
3. Abrir el enlace en modo avión y luego reconectar.
4. Doble toque en "Acepto".
5. Con el principal apagado o dormido: enviar desde el respaldo y comprobar que el WhatsApp sale después.
6. Quitar Tracer a un operativo: no aparece en el menú; si abre Tracer, ve el bloqueo, y no hay sesión antigua silenciosa con el Tracer nuevo.
7. Dejar Horarios en "Ver": puede navegar, pero no guardar, con un mensaje claro.
8. Restablecer: vuelve exactamente a lo de antes.

---

## 12. Criterios de aceptación (verificables)

1. **CA-01:** con `POST /turn-requests` de 10 turnos válidos, la respuesta llega en menos de 3 s con `summary.created=10`. En menos de 2 min, los 10 tienen `channels.correo = enviado` (o `omitido` si no tienen correo) y, con la sesión de WhatsApp abierta, `channels.whatsapp = enviado`.
2. **CA-02:** repetir el mismo POST sin `resend` devuelve `deduped:true` en los 10 y no envía mensajes nuevos (se comprueba en los logs y en `attempts`).
3. **CA-03:** al pulsar "Acepto" en WhatsApp, en menos de 10 s el turno queda con `estado='confirmado'` y `request.status='aceptada'`, `respondedVia='whatsapp'`, y el trabajador recibe la confirmación. Pulsar otra vez no cambia nada (`duplicada`).
4. **CA-04:** el enlace funciona sin sesión, devuelve solo los campos de §5.2 (verificado por inspección del JSON) y, después de una respuesta, otra decisión distinta da `409`.
5. **CA-05:** un enlace vencido o de una solicitud reenviada da `410`. Un token inventado da `404` y, al superar el límite, `429`.
6. **CA-06:** una solicitud sin respuesta pasa a `vencida` a la hora de `expiresAt` (±60 s con el servidor despierto, o en la siguiente lectura), sin cambiar `Turn.estado`. El supervisor que la envió recibe **un** correo.
7. **CA-07:** un operativo que hace `PATCH /turns/<turno ajeno>/status` recibe `403 NOT_ASSIGNEE`. En su propio turno, `estado:'finalizado'` da `403 FORBIDDEN_STATUS`. Admin y supervisor siguen pudiendo "Confirmar" desde la tabla de gestión, y queda `onBehalf:true`.
8. **CA-08:** un usuario sin `accessOverrides` recibe los mismos `allowedModules` y `permissionLevels` en `/auth/login` y `/auth/session` que antes del despliegue (prueba de foto en verde), y entra a Tracer y Horarios igual que antes.
9. **CA-09:** después de `PUT /users/X/access { deny:['trazabilidad'] }`, en ≤ 15 s: `GET /auth/session` de X ya no incluye `trazabilidad`, `POST /trazabilidad/api/auth/exchange` con su JWT da `403 MODULE_DENIED`, y su sesión de Tracer ya abierta (si tiene `uid`) da `403` en la siguiente petición. Tracer nuevo no abre una sesión antigua como respaldo.
10. **CA-10:** con `levels:{academia:'view'}`, el embed devuelve `accessLevel:'view'`, los GET funcionan y cualquier POST, PATCH o DELETE da `403 READ_ONLY`. La UI de Horarios lo impide antes y muestra "Solo lectura".
11. **CA-11:** `PUT /users/<admin>/access` da `409 TARGET_IS_ADMIN`. `PUT /users/<yo>/access` da `403 SELF_EDIT`. Degradar al último admin da `409 LAST_ADMIN`. Cada cambio válido deja un documento en `accessAudit`.
12. **CA-12:** `POST /whatsapp-turnos/send-turn-confirmation` con el `turnId` de otra empresa da `404` (N1).
13. **CA-13:** `GET /health` responde `apiLevel: 3` en los dos servidores antes de publicar Klock. Klock con un backend viejo muestra el mensaje de "función no disponible" y usa el envío anterior.
14. **CA-14:** `npm test` y `npx tsc --noEmit -p .` en verde en el backend, y el build de Vite en verde en los tres frontends.
