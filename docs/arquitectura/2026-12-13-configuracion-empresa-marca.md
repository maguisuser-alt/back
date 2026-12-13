# Configuración de empresa en Klock: marca, WhatsApp, cargo Administrador y Trazabilidad

- **Fecha:** 2026-12-13
- **Autor:** architect
- **Estado:** propuesta para implementar en esta tanda (1–2 días, dos carriles). Antes de producción se muestran capturas al dueño.
- **Insumo:** `/home/user/reportes/17-mercado-configuracion-marca.md` (market-researcher)
- **ADR:** [0008 PATCH /settings con lista blanca](adr/0008-settings-lista-blanca-escritura-puntual.md) · [0009 marca por empresa con paleta derivada](adr/0009-marca-por-empresa-paleta-derivada.md) · [0010 fuente de verdad de trazabilidad y preferencias del admin](adr/0010-fuente-verdad-trazabilidad-preferencias-admin.md) · [0011 puente de trazabilidad en turnos](adr/0011-puente-trazabilidad-en-turnos.md) · [0012 página Configuración unificada](adr/0012-pagina-configuracion-unificada.md) · [0013 auditoría de configuración](adr/0013-auditoria-configuracion.md)
- **Línea base verificada (backend):** el HEAD local es `80743ab` y contiene `dcdc499` (mismo mensaje de commit; 17 commits después en el historial local). `API_LEVEL = 3` (`src/app.ts:74`). `npx tsc --noEmit -p .` sin errores. `npm test` → 458 pruebas: 450 pasan, 8 se omiten y 0 fallan.
- **Klock:** HEAD `2f26103`. **Tracer:** `bcf55af`. **Horarios:** `ff076c3`.

Petición del dueño, textual: *"investiguen y rediseñen Klock turnos colocando la sección de WhatsApp configuración para modificar el color de la app por compañía, muéstrame un diseño distinto y agradable para el usuario, colocando el cargo de admin con sus permisos y pudiendo modificar la configuración de trazabilidad igual que en 'panel-root', la única diferencia que las opciones que le saldrán son las que estén activas desde 'panel-root', y opciones que puedan complementar y mejorar el aplicativo."*

---

## 0. Resumen

Esta tanda entrega una **página de Configuración** (`/dashboard/configuracion`) que reúne lo que hoy está disperso o no existe. Tiene seis secciones: Empresa, Apariencia, WhatsApp, Cargos y permisos, Trazabilidad, y Seguridad y datos. Viene con una **dirección visual nueva** para Klock ("Klock Calma"), basada en tokens `--brand-*` que toman el color de cada empresa.

| Id | Entrega | Carril |
|---|---|---|
| O1 | `PATCH /settings` con lista blanca, validación por tipo y por módulo, escritura puntual (`$set` por campo). `enabledModules` solo lo cambia el root. `TurnSwapPanel` sigue funcionando sin cambios. | backend |
| O2 | Página Configuración: navegación lateral en escritorio y lista → detalle en móvil. `?tab=whatsapp` de Gestión redirige. | UI |
| O3 | Color de marca por empresa: vista previa en vivo, paleta calculada en JS, contraste WCAG automático, sin parpadeo (script temprano + `localStorage`), `meta theme-color` y los violetas fijos migrados a tokens. Logo PNG/JPG opcional (P2). | ambos |
| O4 | Trazabilidad en Configuración: puente `GET/PUT /turnos/api/settings/tracer-features` con el `companyId` de la sesión. Muestra los mismos grupos que `SettingsPage` de Tracer, **solo los permitidos por el root**. | ambos |
| O5 | Fila fija "Administrador" con sus permisos, solo lectura. | UI |
| O6 | `watermark*` y `locationsEnabled` en el panel root. | ambos |
| O7 mín. | Tracer y Horarios heredan el color por `postMessage` `brand:update`, con el origen verificado (P2). | UI |
| O9 | Barra de guardado con "cambios sin guardar", descartar y bloqueo al salir de la página. | UI |
| O10 mín. | Auditoría de quién cambió qué y cuándo en la configuración (`configAudit`), con "Último cambio" visible. | backend |
| Datos | Una sola fuente de verdad para trazabilidad (`company_settings`). El root ya no pisa las preferencias del admin, y una opción revocada y vuelta a conceder recupera la preferencia (ADR 0010). | backend |

**Orden:** primero backend-dev (B1 → B6), y fullstack-ui en paralelo contra los contratos de la §4. Despliegue: backend en los dos servidores (`API_LEVEL=4`), luego Klock (sigue con `MIN_API_LEVEL=3` y degrada con un mensaje), luego Tracer y Horarios (P2).

---

## 1. Verificación del informe de mercado

### 1.1 Afirmaciones clave

| Afirmación del informe | Veredicto | Evidencia | Comentario |
|---|---|---|---|
| "El admin solo ve lo que activó el root" ya existe para trazabilidad (allowed + efectivo) | **Confirmado** | `back/backend/src/domains/trazabilidad/routes/settings.ts:458` (`eff = allowed && doc[k] !== false`), `:481-483` (`allowed`), `:559-564` (admin: `allowed[k] ? body[k] : false`), `lib/features.ts:42-55` (`readAllowed`, default-on y default-off) | — |
| La UI vive en Tracer, `can(k)` | **Confirmado** | `micro-ommex_traser/src/pages/SettingsPage.tsx:94` (`can = allowed[k] === true`). Grupos en `:380-620` | Grupos reales: Escáner; Captura y edición de fotos (`markerEditor`); Productos y datos (`whatsappCatalog`); Acciones del registro (`addProduct`, `selectImage`, `pasteImage`); Registro de actividad (`activityLog`, `registrarActividad`); Compartir y envío (`whatsappUnified`, `whatsappAudio`, `whatsappDocument`, `sendEmail` + `emailTo`); Base de datos (`sheetsEnabled`); Almacenamiento (limpieza); Lugares; Tipos de operación. **No hay interruptores de `watermark*` ni de `whatsappTrazabilidad`.** |
| El JWT de Klock no entra directo a trazabilidad | **Confirmado** | `trazabilidad/middleware/requireToken.ts:70-79`: solo acepta un JWT de turnos o academia si `role === 'root'` | De ahí sale el puente (ADR 0011). |
| PATCH `/api/settings` hace merge arbitrario y reemplaza `enabledModules` | **Confirmado, y es peor** | `turnos/routes/settings.ts:50-52` (spread de claves arbitrarias), `:55-59` (`enabledModules` sin validar) | **Matices nuevos:** (a) `updateCompany` hace `$set` del **documento completo** (`lib/database.ts:173-177`), así que un PATCH puede **revertir** un cambio de módulos que el root haga al mismo tiempo (escritura perdida). (b) `readDatabase()` lee **todas las colecciones de todas las empresas** en cada GET y PATCH (`lib/database.ts:124-140`). (c) El admin puede escribir `settings.trazabilidadSettings` y desincronizar la copia del root. |
| No hay marca por empresa | **Confirmado** | `turnos/types.ts:503-552` (`CompanySettings`), `:554-567` (`Company`) | — |
| "#7C3AED fijo en 64 sitios de 8 archivos (App.css 38…)" | **Cifras inexactas** | `grep` en Klock | Hay **44 apariciones literales de `#7C3AED`**: `App.css` 33, `klock-design-system.css` 3, `KlockLogo.tsx` 2, `components.css` 2, `AttendanceAdminPage.tsx` 2, `update-banner.css` 1 e `index.html` 1. A eso se suman **18 `rgba(124,58,237,…)`** (`klock-design-system.css` 10, `App.css` 7, `components.css` 1) y **32 tonos violeta derivados** (`#6D28D9`, `#8B5CF6`, `#EDE9FE`…). Además hay **dos sistemas de tokens paralelos**: `--klock-primary*` (`klock-design-system.css:15-20,63-68`) y `--clr-purple*` (`App.css:14-16`). Los SVG de `public/` (13 apariciones) y `theme_color` del manifest (`vite.config.ts:46`) no se pueden personalizar por empresa. |
| Tracer usa azul `#2563eb` | **Confirmado** | `micro-ommex_traser/src/index.css:96-99` (claro), `:152-155` (oscuro) | Horarios usa `--hz-primary: #2563eb` (`academia-product/src/horarios.css:7-9`). |
| WhatsApp ya es pestaña en Gestión | **Confirmado** | `Asignacion-register/src/pages/AttendanceAdminPage.tsx:998-1006` y `:1252-1262` | **Matiz:** la pestaña también la ven los **supervisores** que tienen `whatsapp-turnos`, y `PUT /whatsapp-config` acepta `admin` y `supervisor` (`turnos/routes/whatsapp-config.ts:144`). Si la Configuración fuera solo para admin, los supervisores perderían WhatsApp. Ver la §2.3. |
| "Administrador" no es un cargo editable | **Confirmado** | Rol en `turnos/types.ts:12-16`; `lib/access.ts:103-105` (admin = todos los módulos de la empresa) y `:164-166` (admin = `full`); `DashboardLayout.tsx:348` | La fila "Administrador" se calcula en el cliente con `company.enabledModules`. No necesita backend. |
| `watermark*` y `locationsEnabled` no están en el panel root | **Confirmado** | `RootPanelPage.tsx:160-175` (`TRACER_OPTIONS`); `turnos/routes/root.ts:284-348` (el cuerpo tampoco los acepta) | **Matiz:** `locationsEnabled` en el servidor solo usa `allowed` (`trazabilidad/routes/operations.ts:23-28`). Un interruptor del admin no haría nada, así que queda **solo para el root**. |
| Datos duplicados y la preferencia del admin se pierde al revocar y volver a conceder | **Confirmado, y es peor** | `root.ts:325-348` arma el objeto **con todas las claves**; `trazabilidad/routes/settings.ts:538-548`, en la rama root (`:543`), hace `$set[k] = body[k]` para **todas** | **Cada vez que el root guarda cualquier cambio de trazabilidad, se resetean todas las preferencias del admin**, no solo al revocar. Además `emailTo` siempre viaja como cadena (`root.ts:329`), así que **el root borra el correo que configuró el admin** si en su copia estaba vacío (`settings.ts:555-557`). |
| Tracer refresca cada 60 s, al volver a la pestaña y por BroadcastChannel | **Confirmado** | `micro-ommex_traser/src/lib/tracer-features.ts:38-43,136-153` | `BroadcastChannel` solo funciona **dentro del mismo origen**: desde Klock no llega al iframe. Lo que sirve es `postMessage` `trazabilidad:refresh` (`Asignacion-register/src/pages/TrazabilidadPage.tsx:64-75`). |
| Puente `/api/company/tracer-features` y `/api/company/branding` | **Ruta corregida** | No existe ningún router `/api/company`. `settingsRouter` ya exige `admin` (`turnos/routes/settings.ts:9`) | Se monta en `/turnos/api/settings/tracer-features` y `/turnos/api/settings/branding`. La lectura de la marca, para cualquier rol, va en `/turnos/api/companies/me/branding`. |
| "Solo root: whatsappTrazabilidad" | **Matiz** | Está en `FEATURE_KEYS` (`lib/features.ts:9`) y el admin **sí puede** escribirlo por `PUT /settings/features` si está permitido | Solo lo oculta la UI de Tracer. El puente lo trata como **solo root** (lista `ADMIN_TRACER_KEYS`). |

### 1.2 Hallazgos nuevos que afectan al alcance

1. **`/auth/session` es el canal natural para propagar la marca.** Ya lee la empresa con consultas puntuales (`turnos/routes/auth.ts:204-246`), calcula un `version` por hash y Klock lo sondea (`src/lib/session-sync.ts:63`). Si se agrega `company.branding` (sin el logo), el cambio de color llega a todos los dispositivos sin endpoints nuevos de sondeo.
2. **Lectores "crudos" de `company_settings`.** `operations.ts:1508-1510` (`settings.sendEmail === true`) y `whatsapp-web.ts:231-232` (`doc.whatsappUnified`) leen el valor guardado, no el efectivo. Por eso, al revocar, **hay que seguir escribiendo `doc[k] = false`**. La preferencia del admin se guarda aparte (`adminPrefs`, ADR 0010).
3. **`PUT /trazabilidad/api/settings/features` no comprueba el rol.** Cualquier sesión de Tracer de la empresa, incluso de un operativo, puede cambiar las funciones permitidas (`trazabilidad/routes/settings.ts:499-515`). Solo lo protege la UI (`SettingsPage` redirige si no es admin). **Queda fuera de esta tanda** porque endurecerlo puede romper sesiones legacy (`TRAZABILIDAD_LEGACY_SESSION`). Se registra como riesgo R6 y el puente de Klock sí exige admin.
4. **Caché de `whatsappUnified`.** Dura 30 s por proceso (`whatsapp-web.ts:262-289`). El puente la limpia en el proceso que atiende la petición, y el otro servidor tarda como máximo 30 s. Se acepta.
5. **El design system declara `Inter`, pero no la carga** (`klock-design-system.css:109`; no hay `@font-face` ni Google Fonts). En la práctica se usa la fuente del sistema. La nueva dirección visual **no añade fuentes descargables** (PWA sin conexión).

---

## 2. Arquitectura objetivo

### 2.1 Módulos y responsabilidades

```mermaid
flowchart LR
  subgraph Klock[Klock (Vercel)]
    CFG[ConfiguracionPage<br/>/dashboard/configuracion/:section]
    BR[lib/brand<br/>palette.ts · brand-store.ts]
    EARLY[index.html<br/>script temprano]
    TRZ[TrazabilidadPage iframe]
    HZ[AcademiaPage iframe]
    RP[RootPanelPage]
  end
  subgraph API[backend turnos]
    S[settingsRouter (admin)<br/>PATCH /settings · /settings/branding · /settings/tracer-features · /settings/audit]
    C[companiesRouter<br/>GET /companies/me/branding]
    A[authRouter GET /auth/session<br/>+company.branding]
    R[rootRouter PATCH /root/companies/:id/modules]
  end
  subgraph TZ[backend trazabilidad (mismo proceso)]
    F[lib/features.ts + lib/tracer-features-admin.ts<br/>applyFeaturesUpdate · readFeatureView]
  end
  M1[(companies<br/>+branding)]
  M2[(company_settings<br/>+adminPrefs)]
  M3[(configAudit)]
  M4[(company_logos)]
  CFG --> S & C
  BR --> EARLY
  A --> BR
  S --> M1 & M3 & M4
  S --> F --> M2
  R --> F
  RP --> R
  BR -- postMessage brand:update --> TRZ & HZ
```

| Módulo | Responsabilidad |
|---|---|
| `turnos/lib/company-settings.ts` (nuevo) | Lista blanca `SETTINGS_SPEC` (tipo, rango, módulo requerido y tipo de empresa) y `validateSettingsPatch()` puro, que devuelve `{ $set, $unset, ignoredKeys, errors }`. |
| `turnos/routes/settings.ts` | PATCH endurecido y nuevas subrutas de marca, trazabilidad y auditoría. Almacén inyectable `CompanySettingsStore`, como `UserAccessStore` en `routes/user-access.ts:22-30`. |
| `turnos/lib/branding.ts` (nuevo) | Validación de `#RRGGBB` y del logo (bytes mágicos y tamaño). |
| `trazabilidad/lib/tracer-features-admin.ts` (nuevo) | `ADMIN_TRACER_KEYS`, `readFeatureView(companyId)` y `applyAdminFeatures(companyId, patch, emailTo?)`. Reutiliza `applyFeaturesUpdate` (exportada). |
| `trazabilidad/routes/settings.ts` | `applyFeaturesUpdate` según el ADR 0010 (diferencia contra `allowed`, `adminPrefs`). |
| `turnos/routes/root.ts` | Acepta `locationsEnabled` y `watermark*`. Solo sincroniza `emailTo` si cambió. Devuelve `tracerState` por empresa leído de `company_settings`. |
| `turnos/lib/config-audit.ts` (nuevo) | `insertConfigAudit()` y `lastConfigChange()`. |
| Klock `src/lib/brand/palette.ts` (nuevo) | Funciones puras: hex → paleta clara y oscura, contraste WCAG y ajuste automático. |
| Klock `src/lib/brand/brand-store.ts` (nuevo) | Aplica la paleta (`<style id="klock-brand">`, `meta theme-color`), guarda la caché en `localStorage` y la difunde a los iframes. |
| Klock `src/pages/configuracion/*` (nuevo) | La página, una sección por archivo y la barra de guardado. |

### 2.2 Navegación y rutas (Klock)

- `/dashboard/configuracion`: en escritorio redirige a la primera sección visible. En móvil (≤ 768 px) muestra la **lista** de secciones.
- `/dashboard/configuracion/:section`, con `section ∈ empresa | apariencia | whatsapp | cargos | trazabilidad | seguridad`. Si la sección no existe o no es visible, redirige a `/dashboard/configuracion`.
- **Gestión `?tab=whatsapp`:** el id `whatsapp` se mantiene en la lista de `usePageTab` y, al seleccionarlo, se renderiza `<Navigate replace to="/dashboard/configuracion/whatsapp" />`. Así no se rompen los enlaces guardados ni las notificaciones. La pestaña sale de `PageTabs` y en su lugar queda un enlace "WhatsApp → Configuración" en la cabecera de Gestión.
- Menú: "Configuración" (icono engranaje) va **al final** del grupo de administración, visible si al menos una sección es visible para el usuario.

### 2.3 Visibilidad por rol y por lo que activó el root

La regla de producto es: **lo que el root no activó no se muestra** (se oculta, no se atenúa). Aplica tanto a las opciones como a las secciones.

| Sección | admin | supervisor | operativo | Condición del root (si no se cumple, se oculta) |
|---|---|---|---|---|
| Empresa | editar | — | — | Siempre. Cada campo se oculta si su módulo no está activo (tabla de la §5.1). |
| Apariencia | editar | — | — | Siempre. |
| WhatsApp | editar | editar (como hoy) | — | `whatsapp-turnos` en `enabledModules` **y** en los `allowedModules` del usuario. |
| Cargos y permisos | editar (cargos y accesos por usuario) | — | — | Siempre. La fila Administrador es solo lectura. |
| Trazabilidad | editar | — | — | `trazabilidad` en `enabledModules` **y** al menos una opción de `ADMIN_TRACER_KEYS` permitida. Si no hay ninguna, la sección se oculta. |
| Seguridad y datos | editar | — | — | Siempre. Cada campo depende de su módulo (`biometria-facial`, `geolocalizacion`). |

El supervisor con `whatsapp-turnos` entra a Configuración y **solo ve WhatsApp**. Así nadie pierde lo que hoy tiene en Gestión.

### 2.4 Root frente a admin

| Decide | Root (panel-root) | Admin (Configuración) |
|---|---|---|
| Qué módulos tiene la empresa (`enabledModules`) | Sí | No: el PATCH devuelve `403 ROOT_ONLY_FIELD` |
| Qué funciones de trazabilidad existen (`allowedFeatures`) | Sí | No |
| Si usa una función permitida | Valor inicial al concederla | **Sí**: su preferencia se conserva (ADR 0010) |
| `operationTypesLimit` | Sí | Solo lectura ("Tu plan permite N tipos") |
| `emailTo` | Valor inicial | Sí, si `sendEmail` está permitido |
| `whatsappTrazabilidad`, `locationsEnabled`, `mfe*` | Sí | No: no aparecen en Klock y el puente responde `403 ROOT_ONLY_FEATURE` |
| Color y logo | No (fuera de alcance) | Sí |
| Ajustes de turnos (`CompanySettings`) | — | Sí, con lista blanca y solo los de módulos activos |

---

## 3. Modelo de datos

### 3.1 `companies` (turnos), campo nuevo opcional

```ts
export type CompanyBranding = {
  primaryColor?: string        // '#RRGGBB' en mayúsculas; ausente = violeta Klock
  logoVersion?: number         // >0 si hay logo en company_logos; ausente = sin logo
  version: number              // 1, 2, … (concurrencia optimista)
  updatedAt: string            // ISO
  updatedByUserId: string
}
export type Company = { /* …campos actuales… */ branding?: CompanyBranding }
```

- Los documentos viejos no tienen `branding`, y eso significa marca Klock por defecto. **No hay migración.**
- `CompanySettings` no cambia de forma. `trazabilidadSettings` sigue existiendo como **copia de las decisiones del root** (ADR 0010), y el admin ya no la escribe.
- Índices: ninguno nuevo; se busca por `{ id }`, que ya existe.

### 3.2 `company_logos` (turnos, colección nueva, P2)

| Campo | Tipo | Obligatorio | Nota |
|---|---|---|---|
| `companyId` | string | sí | índice **único** |
| `mime` | `'image/png' \| 'image/jpeg'` | sí | sale de los bytes mágicos, no de lo que declara el cliente |
| `data` | string (base64) | sí | ≤ 96 KB decodificado |
| `width`, `height` | number | sí | ≤ 1024 |
| `version` | number | sí | igual a `companies.branding.logoVersion` |
| `updatedAt`, `updatedByUserId` | string | sí | |

Va **fuera** de `companies` porque `readDatabase()` carga todas las empresas en muchas rutas, y meter 96 KB por empresa allí empeoraría cada petición.

### 3.3 `company_settings` (trazabilidad), campo nuevo opcional

```ts
adminPrefs?: Partial<Record<FeatureKey, boolean>>   // última elección explícita del admin por clave
adminPrefsUpdatedAt?: string
```

- Lo escribe la rama admin de `applyFeaturesUpdate`.
- Al revocar, la rama root lo usa como respaldo si falta (copia el `doc[k]` booleano que haya).
- Documentos viejos: sin `adminPrefs`, una concesión nueva usa `true`, **igual que hoy**.
- `allowedFeatures` y los valores `doc[k]` mantienen su significado. Los lectores crudos (§1.2.2) no cambian.

### 3.4 `configAudit` (turnos, colección nueva)

```ts
export type ConfigAuditDoc = {
  id: string
  companyId: string
  area: 'settings' | 'branding' | 'logo' | 'tracer-features' | 'root-tracer'
  actorUserId: string          // 'root' en cambios del panel root
  actorName?: string
  changes: Array<{ key: string; before: unknown; after: unknown }>  // solo las claves que cambiaron; emailTo se enmascara
  at: string                   // ISO
}
```

- Índice: `{ companyId: 1, at: -1 }`. Se crea en `ensureIndexes` junto a `accessAudit` (`turnos/lib/mongodb.ts:107-112`).
- Sin IP, sin user-agent y sin datos biométricos (Ley 1581, minimización). `emailTo` se guarda enmascarado (`a***@dominio.com`).
- Sin TTL en esta tanda porque el volumen es bajo. Retención: queda pendiente para cuando haya una política (fuera de alcance).

---

## 4. Contratos de API

Todas las rutas están bajo `/turnos/api`. La empresa sale **siempre** de la sesión (`request.authUser`), nunca del cuerpo ni de la query. Los errores tienen la forma `{ code: string; message: string; details?: unknown }`, con el mensaje en español listo para mostrar. `rejectMongoOperators` sigue activo (`turnos/index.ts:77`).

### 4.1 `GET /settings` (admin), con un campo extra

La respuesta actual no cambia y se agrega `lastChange`:

```ts
type SettingsResponse = {
  tipo: 'empresa' | 'academia'
  enabledModules: AccessModule[]
  settings: CompanySettings
  lastChange: { at: string; actorName: string; area: ConfigAuditDoc['area'] } | null   // NUEVO
}
```

Lee con `findOne({ id })` en lugar de `readDatabase()`.

### 4.2 `PATCH /settings` (admin), endurecido (O1, ADR 0008)

```ts
type SettingsPatchBody = {
  settings?: Partial<Record<SettingsKey, boolean | number | string | null>>  // null = volver al valor por defecto ($unset), solo en campos opcionales
  enabledModules?: AccessModule[]      // aceptado SOLO si es igual al actual; si difiere → 403
}
type SettingsPatchResponse = SettingsResponse & {
  message: string
  ignoredKeys?: string[]               // desconocidas o reservadas (trazabilidadSettings, branding)
}
```

Ejemplo. `TurnSwapPanel.tsx:149` envía `{ "settings": { "permitirPermutaTurnos": true } }` y recibe `200` con `{ "message": "Configuración actualizada correctamente.", "tipo": "empresa", "enabledModules": [...], "settings": {...}, "lastChange": {...} }`. **Sin cambios para ese llamador.**

| Código | `code` | Mensaje |
|---|---|---|
| 400 | `INVALID_SETTING` | "El valor de «Recargo nocturno» debe estar entre 0 y 300." `details: { key, reason }` |
| 400 | `INVALID_BODY` | "El cuerpo de la petición no es válido." |
| 403 | `ROOT_ONLY_FIELD` | "Los módulos de la empresa solo los cambia el administrador del sistema." |
| 403 | `SETTING_NOT_AVAILABLE` | "Esta opción no está incluida en los módulos de tu empresa." `details: { key, module }` |
| 404 | `COMPANY_NOT_FOUND` | "Empresa no encontrada." |

- **Atomicidad:** se valida todo y, si hay algún error, no se escribe nada. Después hace un solo `updateOne({ id }, { $set: { 'settings.k': v, … }, $unset: {...} })`.
- **Idempotencia:** escribe valores absolutos, así que reintentar es seguro.
- **Concurrencia:** gana la última escritura, **por campo**. Ya no se reescribe el documento completo, y con eso se cierra la escritura perdida de `enabledModules`.
- Cada PATCH que cambia algo inserta un `configAudit` (`area: 'settings'`) con las claves que cambiaron. Si no cambió nada, no se audita.

### 4.3 `GET /companies/me/branding` (cualquier usuario autenticado)

```ts
type BrandingView = {
  companyId: string
  primaryColor: string | null          // null = marca Klock
  version: number                      // 0 si nunca se configuró
  logo: { dataUrl: string; version: number; width: number; height: number } | null
  updatedAt: string | null
}
```

```json
{ "companyId": "c_123", "primaryColor": "#0E7C66", "version": 3,
  "logo": null, "updatedAt": "2026-12-13T15:02:11.000Z" }
```

- Cabeceras: `ETag: "b3-l0"` y `Cache-Control: private, no-cache`. Con `If-None-Match` igual responde `304`.
- Errores: `401` (sesión) y `404 COMPANY_NOT_FOUND`.
- **`GET /auth/session`** agrega `company.branding = { primaryColor: string|null, version: number, logoVersion: number }`, sin `dataUrl`. Esto cambia su `version` y `session-sync` dispara la recarga de la marca.

### 4.4 `PUT /settings/branding` (admin)

```ts
type BrandingPutBody = { primaryColor: string | null; expectedVersion: number }   // null = restablecer
```

| Código | `code` | Mensaje |
|---|---|---|
| 200 | — | `BrandingView` |
| 400 | `INVALID_COLOR` | "Elige un color en formato #RRGGBB." |
| 409 | `VERSION_CONFLICT` | "Otra persona cambió la apariencia. Recargamos los valores actuales." `details: { current: BrandingView }` |

- La escritura es condicional: `{ id, 'branding.version': expectedVersion }` o, si `expectedVersion` es 0, `branding.version` ausente. Si no coincide, responde 409.
- **El servidor no ajusta el color**: guarda el que eligió el admin. El ajuste de contraste es determinista y lo calcula el cliente (ADR 0009), así un ajuste futuro del algoritmo no obliga a migrar datos.
- Audita (`area: 'branding'`).

### 4.5 `PUT /settings/branding/logo` y `DELETE /settings/branding/logo` (admin, P2)

```ts
type LogoPutBody = { dataUrl: string; expectedVersion: number }  // 'data:image/png;base64,…' o 'data:image/jpeg;base64,…'
```

| Código | `code` | Mensaje |
|---|---|---|
| 200 | — | `BrandingView` |
| 413 | `IMAGE_TOO_LARGE` | "El logo debe pesar menos de 96 KB. Lo reducimos automáticamente; prueba con otra imagen." |
| 415 | `UNSUPPORTED_IMAGE` | "Solo se aceptan logos PNG o JPG." (SVG y GIF quedan **rechazados**) |
| 400 | `INVALID_IMAGE` | "No pudimos leer la imagen." (bytes mágicos o dimensiones no válidos, o lado > 1024) |
| 409 | `VERSION_CONFLICT` | Igual que en la §4.4 |

El cliente redimensiona con un canvas a 512×160 como máximo y lo vuelve a codificar, lo que también elimina EXIF y GPS. El servidor verifica de nuevo los bytes mágicos (`89 50 4E 47` / `FF D8 FF`) y las dimensiones (IHDR / SOF). Se sirve como `data:` URL dentro de `BrandingView`: nunca como ruta servida, nunca como SVG y sin HTML.

### 4.6 `GET /settings/tracer-features` (admin; O4, ADR 0011)

```ts
type AdminTracerKey =
  | 'scannerEnabled' | 'markerEditor' | 'whatsappCatalog'
  | 'addProduct' | 'selectImage' | 'pasteImage'
  | 'activityLog' | 'registrarActividad'
  | 'whatsappUnified' | 'whatsappAudio' | 'whatsappDocument' | 'sendEmail'
  | 'sheetsEnabled'
  | 'watermark' | 'watermarkDate' | 'watermarkTime' | 'watermarkLocation'

type TracerFeaturesAdminView = {
  available: boolean                                   // false si la empresa no tiene el módulo 'trazabilidad'
  features: Partial<Record<AdminTracerKey, boolean>>   // SOLO las claves permitidas por el root; valor EFECTIVO
  emailTo: string | null                               // null si sendEmail no está permitido (se oculta)
  operationTypesLimit: number                          // solo lectura; 0 = sin límite
  integrations: { turnosLinked: boolean }
  lastChange: { at: string; actorName: string } | null
}
```

```json
{ "available": true,
  "features": { "scannerEnabled": true, "addProduct": true, "selectImage": true, "pasteImage": false,
                "sendEmail": true, "watermark": true, "watermarkDate": true, "watermarkTime": true, "watermarkLocation": false },
  "emailTo": "bodega@empresa.co", "operationTypesLimit": 5,
  "integrations": { "turnosLinked": false }, "lastChange": null }
```

- Los valores salen de la misma función que `GET /trazabilidad/api/settings/features` (`readFeatureView`), así que **las dos vistas no pueden divergir**.
- Si `available` es `false`, responde `200` con `features: {}` y la UI oculta la sección.

### 4.7 `PUT /settings/tracer-features` (admin)

```ts
type TracerFeaturesPutBody = {
  features?: Partial<Record<AdminTracerKey, boolean>>
  emailTo?: string            // 'a@b.co, c@d.co' — máx. 5, cada uno ≤ 254; '' = vaciar
}
// Respuesta 200: TracerFeaturesAdminView (estado nuevo)
```

| Código | `code` | Mensaje |
|---|---|---|
| 400 | `INVALID_BODY` | "Los valores deben ser verdadero o falso." |
| 400 | `INVALID_EMAIL` | "Revisa estos correos: x@, y." `details: { invalid: string[] }` |
| 403 | `ROOT_ONLY_FEATURE` | "Esta opción solo la cambia el administrador del sistema." `details: { keys }` (`whatsappTrazabilidad`, `locationsEnabled`, `mfe*`, `operationTypesLimit`) |
| 403 | `FEATURE_NOT_ALLOWED` | "Una de las opciones ya no está disponible en tu plan. Actualizamos la lista." `details: { keys }`. Puede pasar si el root revocó mientras el admin editaba. La UI recarga. |
| 409 | `TRAZABILIDAD_DISABLED` | "Tu empresa no tiene Trazabilidad activa." |

- Implementación: `applyAdminFeatures` → `applyFeaturesUpdate({ companyId, ...features }, false)`. Si llega `emailTo`, se hace `$set` aparte. Después, `configAudit` (`area: 'tracer-features'`).
- Idempotente (valores absolutos) y por clave.
- Klock, después del 200, dispara `window.dispatchEvent(new CustomEvent('trazabilidad:features-updated', { detail: { companyId } }))`, el mismo evento que ya usa `RootPanelPage.tsx:512`. Los demás dispositivos lo reciben con el sondeo de 60 s de Tracer.

### 4.8 `GET /settings/audit?area=&limit=` (admin, O10 mínimo)

Respuesta: `{ items: Array<Pick<ConfigAuditDoc,'area'|'actorName'|'changes'|'at'>> }`, con `limit` ≤ 50 (por defecto 20) y orden `at` descendente. Sirve para el enlace "Ver historial" de cada sección (P2 en la UI; el endpoint va en P1).

### 4.9 `PATCH /root/companies/:id/modules` (root; O6 y ADR 0010)

- `trazabilidadSettings` acepta además `locationsEnabled`, `watermark`, `watermarkDate`, `watermarkTime` y `watermarkLocation`. **Solo se incluyen si llegan como booleanos**, para que un panel viejo que no los envía no los conceda ni los revoque.
- `emailTo` solo se propaga a `company_settings` si cambió respecto a la copia anterior en `companies.settings.trazabilidadSettings.emailTo`. Para eso hay un `findOne` con proyección antes del `updateOne`.
- La respuesta agrega `tracerState` (ver abajo). Cada sincronización que cambia algo audita `area: 'root-tracer'` con `actorUserId: 'root'`.

### 4.10 `GET /root/companies` (root), con un campo extra

Cada empresa agrega `tracerState?: { allowed: Record<FeatureKey, boolean>; effective: Record<FeatureKey, boolean>; emailTo: string; operationTypesLimit: number }`, leído de `company_settings` con **una sola** consulta `find({ companyId: { $in: ids } })`. El panel root inicializa sus interruptores con `tracerState.allowed` cuando existe y, si no, con la copia `trazabilidadSettings`, como hoy. Al lado de una opción permitida que la empresa apagó muestra el chip "Apagada por la empresa".

---

## 5. Reglas y validaciones

### 5.1 Lista blanca de `PATCH /settings` (`SETTINGS_SPEC`)

| Clave | Tipo y rango | `null` | Módulo requerido / tipo |
|---|---|---|---|
| `requireBiometric` | boolean | no | `biometria-facial` |
| `habilitarLivenessDetection` | boolean | sí | `biometria-facial` |
| `requirePhoto` | boolean | no | — |
| `requireLocationValidation` | boolean | no | `geolocalizacion` |
| `allowAutoCloseMinutes` | entero 0–1440 | no | — |
| `autoCloseGraceMinutes` | entero 0–1440 | sí | — |
| `defaultConfirmHoursLimit` | número 0–168 | no | — |
| `timezone` | IANA válido (`Intl.DateTimeFormat`) | no | — |
| `billingRateDefault` | número 0–10.000.000 | sí | `facturacion` · empresa |
| `recargoNocturno`, `recargoFestivo` | número 0–300 | sí | `horas-extras-recargos` · empresa |
| `recargoDominical` | número 0–300 | sí (`null` = el legal por fecha) | `horas-extras-recargos` · empresa |
| `nocturnoInicioHora`, `nocturnoFinHora` | entero 0–23 | sí | `horas-extras-recargos` · empresa |
| `jornadaOrdinaria` | número 1–24, pasos de 0,5 | sí | empresa |
| `permitirTeletrabajo` | boolean | sí | `teletrabajo` · empresa |
| `permitirPermutaTurnos` | boolean | sí | empresa |
| `recordatorioMinutosAntes` | entero 0–1440 | sí | `whatsapp-turnos` · empresa |
| `maxInasistenciaPorcentaje` | 0–100 | sí | academia |
| `duracionBloque` | entero 5–240 | sí | academia |
| `alertaFaltasConsecutivas` | entero 1–30 | sí | academia |
| `toleranciaIngresoMin` | entero 0–120 | sí | academia |
| `maxTardanzaSinFaltaMin` | entero 0–240 | sí | academia |
| `requiereExcusaFormal`, `habilitarQrDinamico`, `requiereConfirmacionDocente` | boolean | sí | academia |
| `trazabilidadSettings`, `branding` | — | — | **reservadas**: se ignoran (`ignoredKeys`) |

Los módulos efectivos son `company.enabledModules ?? getDefaultModulesByType(tipo)`, la misma regla de `lib/access.ts:99`. La UI usa esta misma tabla, copiada en `src/pages/configuracion/settings-spec.ts`, para ocultar campos. **Fuente única de los rangos:** el backend. La UI copia la tabla y la prueba `settings-spec.contract.test` compara las claves.

### 5.2 Trazabilidad: rama root y rama admin de `applyFeaturesUpdate` (ADR 0010)

Sean `A = allowed[k]` (antes), `B = body[k]` (booleano enviado), `P = adminPrefs[k]` y `D = doc[k]`.

**Rama root:**

| Situación | `allowedFeatures[k]` | `doc[k]` | `adminPrefs[k]` |
|---|---|---|---|
| Concede (A=false, B=true) | true | `P ?? true` | sin cambio |
| Mantiene (A=true, B=true) | true | **sin cambio** (se conserva la elección del admin) | sin cambio |
| Revoca (A=true, B=false) | false | `false` (para los lectores crudos) | si `P` no existe y `D` es booleano: `P = D` |
| Sigue revocada (A=false, B=false) | false | `false` | sin cambio |
| Clave no enviada | sin cambio | sin cambio | sin cambio |

**Rama admin:**

| Situación | `doc[k]` | `adminPrefs[k]` |
|---|---|---|
| Clave permitida | `B` | `B` |
| No permitida | **no se escribe** (antes se escribía `false`; el efectivo ya era `false`) | no se escribe |

`operationTypesLimit` y `emailTo` en la rama root no cambian, salvo que `emailTo` solo se propaga si el root lo cambió (§4.9).

---

## 6. Diseño visual: "Klock Calma"

### 6.1 Dirección

Klock pasa de la estética "violeta con brillos sobre fondo oscuro" a una interfaz **tranquila, clara por defecto y orientada a tareas**:

- **Neutros cálidos y el color de marca usado con mesura.** El color de la empresa aparece en tres lugares: la acción principal, el elemento activo del menú y los acentos de las tarjetas (iconos con fondo tintado). Nunca en fondos grandes. Así cualquier color de empresa se ve bien.
- **Sin brillos ni gradientes radiales.** `--klock-ambient-bg` pasa a un fondo plano. Se quitan los `*-glow` de los botones y se usan sombras cortas y neutras.
- **Tarjetas planas** con borde de 1 px y radio de 16 px. Las superficies se separan con borde y no con sombra intensa.
- Funciona igual en claro y oscuro. El modo sigue siendo la preferencia del usuario (`klock-theme`). La empresa no fuerza el modo (queda fuera de alcance).

### 6.2 Tokens

Los tokens se definen en `src/klock-design-system.css`. Los nombres viejos pasan a ser **alias**, así que la migración es mecánica.

```css
:root {                     /* valores por defecto = violeta Klock; brand-store los sobrescribe */
  --brand:            #7C3AED;  /* relleno de botones primarios */
  --brand-hover:      #6D28D9;
  --brand-active:     #5B21B6;
  --brand-on:         #FFFFFF;  /* texto sobre --brand (≥ 4.5:1) */
  --brand-text:       #6D28D9;  /* enlaces y texto de acento sobre --surface (≥ 4.5:1) */
  --brand-soft:       rgba(124,58,237,.08);  /* fondos tintados (chips, icono de tarjeta, ítem activo) */
  --brand-soft-strong:rgba(124,58,237,.15);
  --brand-border:     rgba(124,58,237,.45);  /* bordes de foco y de componentes (≥ 3:1 respecto a surface) */
  --brand-ring:       rgba(124,58,237,.40);
  /* neutros "Calma" — claro */
  --surface-0: #F6F5F2;  --surface-1: #FFFFFF;  --surface-2: #F1F0EC;  --line: #E4E2DC;
  --ink-1: #1C1B19;  --ink-2: #4A4843;  --ink-3: #6E6B64;   /* ink-3 ≥ 4.5:1 sobre surface-1 */
  --radius-card: 16px; --radius-ctl: 12px; --radius-chip: 999px;
}
:root[data-theme="dark"] {
  --surface-0: #12141A;  --surface-1: #191C24;  --surface-2: #222631;  --line: #2C313D;
  --ink-1: #F2F2F0;  --ink-2: #C9CBD1;  --ink-3: #9A9EA8;
}
/* alias de compatibilidad */
:root, :root[data-theme] {
  --klock-primary: var(--brand); --klock-primary-600: var(--brand-hover); --klock-primary-500: var(--brand-text);
  --klock-primary-bg: var(--brand-soft); --klock-primary-bg-strong: var(--brand-soft-strong); --klock-primary-glow: transparent;
  --clr-purple: var(--brand-hover); --clr-purple-mid: var(--brand); --clr-purple-light: var(--brand-soft);
}
```

`--klock-violet` (`klock-design-system.css:43-44`) es un **color de estado semántico** y no se mezcla con la marca: se mantiene como está.

### 6.3 Paleta derivada en JS (`src/lib/brand/palette.ts`)

`derivePalette(hex) → { light: BrandTokens; dark: BrandTokens; adjusted: { light: boolean; dark: boolean } }`, calculada en sRGB y HSL con funciones puras, sin `color-mix` ni `oklch` (Safari viejo).

1. `--brand`: en claro, el color elegido. Si `--brand-on` no llega a 4,5:1 ni con blanco ni con `#111`, se oscurece en pasos de 4 % de L hasta lograrlo. En oscuro se aclara en pasos de 4 % hasta que el contraste con `--surface-1` sea ≥ 3:1 (WCAG 1.4.11).
2. `--brand-on`: blanco o `#111111`, el que dé más contraste (≥ 4,5:1).
3. `--brand-text`: en claro se oscurece hasta ≥ 4,5:1 contra `--surface-1` y `--surface-0`; en oscuro se aclara hasta ≥ 4,5:1 (WCAG 1.4.3).
4. `--brand-hover` / `--brand-active`: L −6 % / −12 % en claro, y +6 % / +12 % en oscuro.
5. `--brand-soft` (8 % claro / 14 % oscuro), `--brand-soft-strong` (15 % / 22 %), `--brand-border` (45 %) y `--brand-ring` (40 %), en `rgba`.
6. `adjusted`: si hubo que ajustar el tono, la UI muestra en Apariencia "Ajustamos un poco el tono para que se lea bien" y la muestra corregida al lado.

Pruebas de la función (`palette.test.ts`, con `node:test` o `vitest`, según lo que tenga Klock): blanco, negro, amarillo `#FFEB3B`, violeta por defecto (debe dar exactamente los tokens actuales ±1 en cada canal) y 50 colores aleatorios con semilla fija. En todos se verifican las razones de contraste.

### 6.4 Sin parpadeo (`index.html` y `brand-store.ts`)

- `localStorage['klock-brand']` guarda `{ v: 1, companyId, version, css: string, themeColor: { light, dark } }`. `css` ya es el texto `:root[data-theme="light"]{…}:root[data-theme="dark"]{…}`, calculado al aplicar la paleta.
- El script temprano que ya existe (`index.html:15-28`) se amplía. Después de fijar `data-theme`, lee `klock-brand`, comprueba que `css` solo tenga `[#0-9a-zA-Z(),.%:;\-\s{}\[\]="]` (defensa contra una caché manipulada), inserta `<style id="klock-brand">` y cambia `meta[name=theme-color]` al valor del modo actual. Todo va dentro de un `try` y, si falla, se queda la marca Klock.
- `brand-store.applyBranding(view)` se llama al iniciar sesión, cuando cambia `session.company.branding.version` y al guardar en Apariencia. Actualiza el `<style>`, el `meta` y la caché, y difunde la marca a los iframes.
- Al **cerrar sesión** se borra `klock-brand` y vuelve la marca Klock (dispositivos compartidos y pantalla de login neutra).
- Limitaciones, que se documentan en la UI de Apariencia: `theme_color` del manifest (`vite.config.ts:46`), la pantalla de inicio de la PWA instalada y los iconos SVG de `public/` **siguen en violeta**. En iOS, la barra de estado de la PWA no usa `theme-color`.

### 6.5 Componentes y layout

| Elemento | Especificación |
|---|---|
| Tipografía | Pila del sistema (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), sin descargas. Escala 13 / 15 / 17 / 20 / 24 / 30 px; pesos 500 / 600 / 700. `font-variant-numeric: tabular-nums` en horas, totales y tablas. Mínimo 16 px en los inputs en móvil (evita el zoom de iOS). |
| Densidad | Cómoda por defecto: filas de 52 px en móvil y 44 px en escritorio, y objetivos táctiles ≥ 44 px. Las tablas de Gestión mantienen su densidad actual. |
| Layout escritorio | Barra lateral de 248 px con el logo de la empresa (o el de Klock) y el nombre arriba. El ítem activo es una "píldora" con `--brand-soft` y texto `--brand-text`. El contenido tiene un máximo de 1200 px y cabecera de página (título 24 px, subtítulo `--ink-3` y acción principal a la derecha). |
| Layout móvil | Título grande de 24 px que se compacta al hacer scroll. La barra inferior actual se conserva (`DashboardLayout`, ≤ 1024 px) y su ítem activo usa `--brand-text`. |
| Tarjetas de inicio por tarea | Reemplazan las métricas sueltas en la parte alta de `DashboardHomePage`. Cada tarjeta tiene icono en un cuadrado de 40 px con `--brand-soft`, título de tarea, una línea de estado, un chip y **una sola** acción. Tarjetas para admin y supervisor: "Turnos de mañana" (N sin cubrir → Asignar), "Respuestas pendientes" (N enviadas sin respuesta → Ver), "Marcaciones de hoy" (N de M → Ver asistencia), "WhatsApp" (solo si está desconectado → Vincular) y "Completa la configuración" (lista de comprobación: color, WhatsApp y cargos; se oculta al completarse). Tarjetas para operativo: "Tu próximo turno", "Solicitudes por responder" y "Marcar entrada". Solo usan datos que la página ya carga (`/companies/management`, `/companies/me`, el tablero de solicitudes). **Ningún endpoint nuevo.** Las métricas actuales bajan a una franja compacta. |
| Chips de estado (`StatusChip`) | Píldora de 24 px con punto y texto, nunca solo color. Tonos: `neutral` (programado, finalizado), `info` (enviada), `success` (confirmado, conectado), `warning` (vencida, pendiente, sin cubrir), `danger` (rechazado, desconectado), `brand` (en curso). Cada tono tiene fondo al 12 % y texto con ≥ 4,5:1 en claro y oscuro. Los colores de éxito, alerta y error **no** dependen de la marca. Reemplaza de forma gradual los `status-badge--*`: en esta tanda se cambian Inicio y Configuración, y el resto queda fuera. |
| Botones | Primario: relleno `--brand` y texto `--brand-on`. Secundario: `--brand-soft` y texto `--brand-text`. Fantasma: texto `--ink-2`. Altura de 44 px y radio de 12 px. Foco: `outline: 3px solid var(--brand-ring)`. |
| Filas de ajustes | Patrón "settings row": etiqueta en 15/600, ayuda en 13 `--ink-3` y control a la derecha (switch de 44×26 px con relleno `--brand` al estar encendido). Las filas se agrupan en tarjetas con título y pie explicativo, como en Polaris o en los ajustes de iOS. |
| Barra de guardado (O9) | Fija abajo: en móvil va encima de la barra inferior y respeta `safe-area-inset-bottom`; en escritorio va dentro del panel de contenido. Texto "Tienes cambios sin guardar (N)", más "Descartar" (fantasma) y "Guardar cambios" (primario, con estado "Guardando…"). Aparece con una transición de 160 ms, desactivada con `prefers-reduced-motion`. |

### 6.6 Página Configuración

```
Escritorio                                        Móvil (lista)          Móvil (detalle)
┌──────────────┬───────────────────────────────┐  ┌──────────────────┐   ┌──────────────────┐
│ Configuración│ Apariencia                    │  │ Configuración    │   │ ‹ Apariencia     │
│ ▸ Empresa    │ Último cambio: Ana · hace 2 h │  │ Empresa        › │   │ ┌──────────────┐ │
│ ● Apariencia │ ┌ Color de la marca ────────┐ │  │ Apariencia     › │   │ │ Color        │ │
│ ▸ WhatsApp ● │ │ [■][■][■][■][■][■] [#…]  │ │  │ WhatsApp  ●Con › │   │ │ [■][■][■]…   │ │
│ ▸ Cargos     │ │ ⚠ Ajustamos el tono…      │ │  │ Cargos y perm. › │   │ ├──────────────┤ │
│ ▸ Trazab.    │ ├ Vista previa ─────────────┤ │  │ Trazabilidad   › │   │ │ Vista previa │ │
│ ▸ Seguridad  │ │ [mini barra][botón][chip] │ │  │ Seguridad      › │   │ └──────────────┘ │
│              │ │ claro | oscuro            │ │  └──────────────────┘   │ [Descartar][Guar]│
│              │ └───────────────────────────┘ │                          └──────────────────┘
│              │ [ Descartar ] [Guardar cambios]│
└──────────────┴───────────────────────────────┘
```

- **Empresa:** tarjeta "Datos de la empresa" de solo lectura (nombre, NIT, correo, teléfono; "Para cambiarlos, escribe a soporte"), "Jornada y cierres" (`jornadaOrdinaria`, `allowAutoCloseMinutes`, `autoCloseGraceMinutes`, `defaultConfirmHoursLimit`, `timezone`), "Recargos" (solo con `horas-extras-recargos`), "Turnos" (`permitirPermutaTurnos`, `permitirTeletrabajo` con `teletrabajo`, `recordatorioMinutosAntes` con `whatsapp-turnos`) y "Cobro" (`billingRateDefault` con `facturacion`). En academia se muestran sus claves.
- **Apariencia:** diez muestras curadas (violeta Klock, índigo, azul, cian, verde azulado, verde, ámbar, naranja, rojo y grafito), un `<input type="color">` y un campo hex. La vista previa en vivo, en claro y oscuro lado a lado, muestra una mini barra lateral, un botón primario, un chip, un enlace y una tarjeta de tarea. **La vista previa aplica la paleta al resto de la app mientras se edita**, y "Descartar" la revierte. Debajo van "Restablecer color Klock", el logo (P2) y el aviso de las limitaciones de la PWA.
- **WhatsApp:** cabecera con el estado de la sesión de empresa, que reutiliza la consulta de `TurnCitationFlow.tsx:114` (`/whatsapp-turnos/status?scope=company`), y el chip Conectado o Desconectado. Debajo van "Vincular o cambiar número" (abre `WhatsAppTurnosSync`, como hoy) y `WhatsAppConfigSection` sin cambios internos, con su propio botón de guardar. **No usa la barra global.**
- **Cargos y permisos:** la primera fila, fija, es "Administrador", con la etiqueta "Rol del sistema", el número de admins activos y los módulos activos de la empresa, todos en "Acceso total". El botón "Ver permisos" abre un panel de solo lectura con el texto "El rol Administrador tiene acceso total a los módulos que tu empresa tiene activos. No se puede limitar; para restringir a una persona, cámbiale el rol." (ADR 0006). Después vienen los cargos existentes, con la misma tarjeta de `AttendanceAdminPage.tsx:1743-1790`, extraída a `PositionsList`, y la lista de personas con "Accesos" (abre `UserAccessModal`, como hoy). La creación y edición de cargos sigue en Gestión, enlazada con "Crear cargo".
- **Trazabilidad:** mismos grupos y textos que `SettingsPage` de Tracer (`src/lib/tracer-settings-groups.ts`), más el grupo **"Fotos"**: `watermark`, `watermarkDate`, `watermarkTime` y `watermarkLocation`, donde los tres últimos solo aparecen si `watermark` está encendido. **Solo aparecen las claves presentes en `features`.** Un grupo sin claves no se renderiza. `emailTo` aparece debajo de "Enviar por correo" cuando está encendido. "Tipos de operación: tu plan permite N" en solo lectura. El enlace "Más ajustes en Trazabilidad (lugares, tipos, limpieza)" abre `/dashboard/trazabilidad`.
- **Seguridad y datos:** `requirePhoto`, `requireBiometric` y `habilitarLivenessDetection` (con biometría), `requireLocationValidation` (con geolocalización). Aviso fijo: "Los datos biométricos y la ubicación son datos sensibles (Ley 1581 de 2012). Actívalos solo si tienes la autorización de tus empleados." Y el enlace a la limpieza automática en Trazabilidad. **No hay texto legal nuevo**: el aviso requiere revisión legal antes de producción (riesgo R8).

---

## 7. Flujos críticos

### 7.1 Guardar ajustes (Empresa / Seguridad / Trazabilidad)

1. **Cargando:** se muestran esqueletos de las tarjetas; la barra lateral está disponible de inmediato.
2. **Error al cargar:** tarjeta "No pudimos cargar la configuración" con "Reintentar". Con **404** (backend viejo durante el failover) se muestra "Esta sección se está actualizando. Intenta en unos minutos.", sin reintento automático.
3. **Sin conexión** (`navigator.onLine === false` o error de red): banner "Sin conexión. Los cambios se guardarán cuando vuelvas a estar en línea…". **No se encolan.** "Guardar" queda deshabilitado con el texto "Sin conexión", y lo editado se conserva en memoria. Es una decisión deliberada: la configuración no se guarda sin conexión, para evitar conflictos.
4. El usuario edita, la barra aparece y "Guardar" envía **solo los campos que cambiaron**.
5. **200:** toast "Cambios guardados", la barra desaparece y se actualiza "Último cambio".
6. **400 `INVALID_SETTING`:** se marca el campo (`details.key`) con el mensaje, la barra sigue visible y el foco va al campo.
7. **403 `FEATURE_NOT_ALLOWED` / `SETTING_NOT_AVAILABLE`:** toast con el mensaje, recarga de la sección y se conservan las demás ediciones que sigan siendo válidas.
8. **Errores de red o 5xx:** un solo reintento automático a los 2 s (las operaciones son idempotentes) y, si falla, toast "No se pudo guardar. Reintentar". La barra se mantiene.
9. **Salir con cambios:** `useBlocker` de react-router 7 muestra el diálogo "Tienes cambios sin guardar · Salir sin guardar / Seguir editando", y `beforeunload` cubre la recarga.

### 7.2 Cambiar el color

```mermaid
sequenceDiagram
  participant U as Admin
  participant K as Klock (Apariencia)
  participant S as brand-store
  participant API as turnos API
  participant O as Otros dispositivos
  U->>K: elige color
  K->>S: preview(hex) → derivePalette → <style id=klock-brand> (sin guardar caché)
  K-->>U: vista previa en vivo + aviso de ajuste si aplica
  U->>K: Guardar
  K->>API: PUT /settings/branding {primaryColor, expectedVersion}
  alt 200
    API-->>K: BrandingView(version+1)
    K->>S: applyBranding (caché + meta + postMessage a iframes)
  else 409
    API-->>K: VERSION_CONFLICT {current}
    K-->>U: "Otra persona cambió la apariencia" + carga current
  end
  O->>API: GET /auth/session (session-sync)
  API-->>O: company.branding.version cambió
  O->>S: applyBranding (sin logo) / GET /companies/me/branding si cambió logoVersion
```

Con "Descartar" o al salir sin guardar, se restaura la paleta que estaba en la caché.

### 7.3 Trazabilidad desde Configuración

1. `GET /settings/tracer-features`. Si `available` es `false` o `features` está vacío, la sección **no aparece** en la navegación. El `GET` se hace al abrir Configuración, en paralelo con `/settings`.
2. El admin edita. Se envía con la barra de guardado (no es autoguardado, a diferencia de Tracer, para mantener la coherencia en Klock).
3. Con `200`: `trazabilidad:features-updated`. Si el iframe de Tracer está montado, recibe `trazabilidad:refresh` (`TrazabilidadPage.tsx:64-75`); si no, lo cargará fresco al abrirse.
4. Con `403 FEATURE_NOT_ALLOWED` (el root revocó mientras tanto): se recarga y la opción desaparece.

### 7.4 El root revoca y vuelve a conceder

1. El admin tiene `pasteImage=false`, así que `adminPrefs.pasteImage = false`.
2. El root revoca `pasteImage`: `allowedFeatures.pasteImage = false` y `doc.pasteImage = false`. `adminPrefs` no cambia.
3. El root guarda otro cambio cualquiera, por ejemplo `sendEmail`. `pasteImage` no se toca, porque `B === A`.
4. El root vuelve a conceder `pasteImage`: `doc.pasteImage = adminPrefs.pasteImage = false`. El panel root muestra "Permitida · Apagada por la empresa".

---

## 8. Seguridad y riesgos

| # | Riesgo | Mitigación en esta tanda |
|---|---|---|
| R1 | Escalada por `PATCH /settings` (módulos, claves arbitrarias) | Lista blanca, `403 ROOT_ONLY_FIELD` y `$set` por campo (ADR 0008). |
| R2 | Escritura perdida entre root y admin sobre `companies` | Se acaba la reescritura del documento completo. La marca usa la versión. |
| R3 | Rendimiento: `readDatabase()` lee todo en `/settings` y `/companies/me` | Las rutas tocadas pasan a `findOne` con proyección. `GET /companies/me` **también** se cambia, porque Inicio y el layout la llaman en cada carga (una línea y una prueba). Las demás rutas quedan como están (fuera de alcance). |
| R4 | Contraste insuficiente con colores de empresa | Ajuste automático en `derivePalette`, con pruebas de razón ≥ 4,5:1 y ≥ 3:1. Los colores de estado son independientes de la marca. |
| R5 | Inyección por la caché de marca o por `postMessage` | Lista de caracteres permitidos en el script temprano. En `brand:update` solo se aceptan valores `^#[0-9A-F]{6}$` o `^rgba\(\d{1,3},\d{1,3},\d{1,3},(0|1|0?\.\d+)\)$`. Se verifican el origen y `event.source === window.parent`. |
| R6 | `PUT /trazabilidad/api/settings/features` sin control de rol | **Fuera de alcance; se documenta.** El puente de Klock exige admin. Lo siguiente sería exigir `session.role ∈ {admin, root}` cuando la sesión venga del canje (`uid` presente), sin tocar las sesiones legacy. |
| R7 | Logo malicioso (SVG con script, polyglot, EXIF con GPS) | Solo PNG/JPG verificados por bytes mágicos, reencodificados por canvas en el cliente, ≤ 96 KB y servidos como `data:` dentro de JSON. Nunca SVG. |
| R8 | Datos sensibles (biometría y ubicación) | El aviso de Ley 1581 en Seguridad y datos requiere revisión legal antes de producción. La auditoría no guarda IP y enmascara `emailTo`. |
| R9 | Parpadeo de tema y caché de la PWA | Script temprano con `<style>` en línea. `index.html` y `sw.js` ya son `no-cache` (`vercel.json`). La caché de marca se invalida por `version` de la sesión. |
| R10 | Dos servidores: caché de `whatsappUnified` de 30 s y `invalidateAccess` local | Se aceptan 30 s de desfase. La marca no tiene caché en el servidor. |
| R11 | Supervisores que pierden WhatsApp | Configuración visible con solo la sección WhatsApp (§2.3). |

---

## 9. Compatibilidad y despliegue

1. **Backend** (los dos servidores, el principal y el relay): `API_LEVEL = 4`. Todos los campos son opcionales; no hay migración. Las colecciones nuevas (`configAudit`, `company_logos`) y sus índices se crean en `ensureIndexes`.
   - **Klock viejo contra backend nuevo:** `TurnSwapPanel` funciona. Nada más en Klock llama a `PATCH /settings`. El panel root viejo no envía `watermark*` y no los toca. `emailTo` solo se sincroniza si cambió.
   - **Tracer sin cambios:** `GET /settings/features` devuelve lo mismo. `PUT` del admin desde Tracer ya no escribe `false` en las claves no permitidas, lo que no cambia el efectivo.
2. **Klock:** `MIN_API_LEVEL` **se mantiene en 3** (`src/lib/backend-failover.ts:50`). Si el failover cae en un servidor viejo, las rutas nuevas devuelven 404 y la UI muestra "Esta sección se está actualizando". La marca usa la caché, y si no hay caché, la marca Klock. Así un respaldo atrasado no queda marcado como incompatible para todo lo demás.
3. **Tracer y Horarios (P2):** reciben `brand:update`. Si Klock es viejo, nunca llega el mensaje y se quedan con el azul.
4. **Reversión:** si se revierte el backend, los campos `branding`, `adminPrefs` y `configAudit` se ignoran. La app vuelve al violeta (el front nuevo, sin `branding` en la sesión, se queda con la caché hasta cerrar sesión; es aceptable). El PATCH vuelve a ser permisivo.
5. **Antes de producción:** capturas con el arnés existente (`/home/user/reportes/diseno/klock/_harness/shoot.js`, Playwright con API simulada) de Inicio, Configuración (todas las secciones) y panel root, en 1366×800 y 390×844, claro y oscuro, con tres colores (violeta por defecto, `#0E7C66` y `#FFEB3B` para mostrar el ajuste). Se guardan en `/home/user/reportes/diseno/klock/configuracion/` y se muestran al dueño. **El despliegue espera su aprobación.**

---

## 10. Plan de pruebas

**Backend (`node:test`, almacenes inyectables, sin Mongo salvo las marcadas):**

- `company-settings.test.ts`: cada clave de `SETTINGS_SPEC` (rango válido e inválido, `null` en obligatorias); claves de módulo apagado (`403`); academia frente a empresa; `trazabilidadSettings` y `branding` en `ignoredKeys`; desconocidas ignoradas; `enabledModules` igual (OK) o distinto (`403`); atomicidad (un error no escribe nada).
- `settings.http.test.ts`: el cuerpo exacto de `TurnSwapPanel` da `200` y la forma de respuesta de siempre; un operativo recibe `403`; el `$set` generado solo tiene rutas `settings.*`; la auditoría solo se escribe si hay cambios.
- `branding.test.ts`: hex válido e inválido; `null` hace `$unset`; `409` por versión; logo PNG y JPG válidos; SVG, GIF y polyglot dan `415`; tamaño de 97 KB da `413`; dimensiones de 1025 dan `400`; el ETag con `304`.
- `tracer-features-admin.test.ts`: `features` solo trae claves permitidas; los valores coinciden con `GET /trazabilidad/api/settings/features` (prueba de paridad sobre los mismos documentos); `ROOT_ONLY_FEATURE`; `FEATURE_NOT_ALLOWED`; `INVALID_EMAIL`; `available=false`.
- `features-root-admin.test.ts` (ADR 0010): tabla de la §5.2 completa; el escenario de la §7.4; un guardado del root sin cambios no altera `doc[k]`; revocar escribe `false` (los lectores crudos siguen correctos); un documento legacy sin `allowedFeatures` ni `adminPrefs` se comporta como hoy al conceder.
- `root.modules.test.ts`: `watermark*` y `locationsEnabled` se aplican solo si son booleanos; `emailTo` sin cambios no se propaga; `tracerState` con una sola consulta.
- `auth.session.test.ts`: aparece `company.branding` y `version` cambia al cambiar el color.
- `mongo-real.test.ts` (ya existe, se amplía): `PATCH /settings` concurrente con `PATCH /root/.../modules` no revierte `enabledModules`.
- Se corren `npx tsc --noEmit -p .` y `npm test`. El criterio es 0 fallos y ≥ 458 pruebas.

**Klock:**

- `palette.test.ts` (§6.3).
- `npm run lint`, `npm run build`.
- Prueba manual guiada: iPhone/Safari (PWA instalada y navegador) y Android/Chrome, con estos casos: arranque sin parpadeo, cambio de color, cambio claro/oscuro, cierre de sesión que vuelve al violeta, modo avión en Configuración y `?tab=whatsapp`.
- Capturas del arnés (§9.5).

**Tracer y Horarios (P2):** `brand:update` desde un origen no permitido se ignora, y un valor inválido se ignora.

---

## 11. Criterios de aceptación

1. `PATCH /settings` con `{ settings: { permitirPermutaTurnos: true } }` responde 200 como hoy. Con `{ enabledModules: [...] }` distinto responde 403 `ROOT_ONLY_FIELD`, y con una clave fuera de rango responde 400 sin escribir nada.
2. Un admin cambia el color y, sin recargar, ve la app y la vista previa con el color nuevo. En otro dispositivo de la misma empresa el color cambia en el siguiente sondeo de sesión, sin cerrar sesión. Al recargar no aparece el violeta ni por un instante.
3. Con un color ilegible (`#FFEB3B`) los botones y enlaces cumplen 4,5:1, y Apariencia muestra "Ajustamos un poco el tono…".
4. Ningún `#7C3AED`, `rgba(124,58,237,…)` ni violeta derivado queda en `src/**/*.css` ni en `src/**/*.tsx` fuera de `klock-design-system.css` (valores por defecto). Se comprueba con `grep`. Los SVG de `public/` y el manifest quedan documentados como excepción.
5. `/dashboard/gestion-asistencia?tab=whatsapp` abre `/dashboard/configuracion/whatsapp`. Un supervisor con `whatsapp-turnos` ve Configuración solo con WhatsApp.
6. En Trazabilidad (Configuración) **solo** aparecen las opciones que el root permitió, con los mismos nombres y grupos que en Tracer. Un cambio ahí se refleja en `GET /trazabilidad/api/settings/features` de inmediato y en Tracer en menos de 60 s.
7. El root guarda un cambio de trazabilidad y las preferencias del admin en las demás claves no cambian. Revocar y volver a conceder recupera la preferencia del admin. El root puede apagar `watermark*` y `locationsEnabled`.
8. La fila "Administrador" aparece primera en Cargos y permisos, con los módulos activos en "Acceso total" y sin controles de edición.
9. Con cambios sin guardar, aparece la barra, y salir de la página pide confirmación. Sin conexión, "Guardar" está deshabilitado y lo editado no se pierde.
10. Cada sección muestra "Último cambio: {nombre} · {hace X}", y `configAudit` registra área, actor, claves y fecha.
11. Las capturas de la §9.5 están aprobadas por el dueño **antes** de desplegar.

---

## 12. Carriles de trabajo

### 12.1 backend-dev (repo `back/backend`)

| Paso | Archivos | Entrega |
|---|---|---|
| B1 | `turnos/lib/company-settings.ts` (nuevo), `turnos/routes/settings.ts`, `turnos/types.ts`, `turnos/lib/company-settings.test.ts`, `turnos/routes/settings.http.test.ts` | O1: `SETTINGS_SPEC`, `validateSettingsPatch`, `CompanySettingsStore` (findOne y updateOne puntual), PATCH y GET con `findOne`. **Lo primero que se entrega** (contrato de la §4.1–4.2). |
| B2 | `turnos/lib/config-audit.ts` (nuevo), `turnos/lib/mongodb.ts` (colección e índice), `turnos/types.ts` (`ConfigAuditDoc`), `GET /settings/audit` | O10. Lo usan B1, B3 y B4. |
| B3 | `turnos/lib/branding.ts` (nuevo), `turnos/routes/settings.ts` (`PUT /branding`), `turnos/routes/companies.ts` (`GET /me/branding` y `GET /me` con `findOne`), `turnos/routes/auth.ts` (`company.branding` en `/session`), pruebas | O3 en el servidor. Logo (`PUT`/`DELETE /branding/logo`, `company_logos`) **solo si da tiempo** (P2). |
| B4 | `trazabilidad/routes/settings.ts` (exportar `applyFeaturesUpdate`, ramas del ADR 0010, `readFeatureView` compartida con `GET /features`), `trazabilidad/lib/tracer-features-admin.ts` (nuevo), `turnos/routes/settings.ts` (`GET/PUT /tracer-features`), pruebas de paridad y de la §5.2 | O4 + datos. |
| B5 | `turnos/routes/root.ts` (claves nuevas condicionales, `emailTo` por diferencia, `tracerState`, auditoría `root-tracer`) | O6 en el servidor y vista del root. |
| B6 | `src/app.ts` (`API_LEVEL = 4`), `turnos/lib/openapi.ts` (rutas nuevas), `tsc` + `npm test` | Cierre. |

**Entrega a fullstack-ui:** al terminar B1, los tipos `SettingsResponse` y `SettingsKey`. Al terminar B3, `BrandingView`. Al terminar B4, `TracerFeaturesAdminView` y `AdminTracerKey`. Mientras tanto, UI trabaja con simulaciones exactas de la §4 en el arnés.

### 12.2 fullstack-ui (repos Klock, luego Tracer y Horarios)

| Paso | Archivos | Entrega |
|---|---|---|
| U1 | `src/klock-design-system.css` (tokens `--brand-*`, neutros Calma, alias), `src/App.css`, `src/components/components.css`, `src/components/update-banner.css`, `src/components/KlockLogo.tsx`, `src/pages/AttendanceAdminPage.tsx` (los 2 literales), `src/components/MicrofrontendsSection.css`, `src/pages/cards.css`, `src/components/ui/ui-atoms.css`, `src/components/FaceScan.tsx`, `src/pages/DashboardHomePage.tsx`, `src/pages/TurnAssignmentsPage.tsx`, `src/pages/ReportsPage.tsx`, `src/layouts/DashboardLayout.tsx` | Migración de los violetas fijos a tokens (criterio 4) y estilo "Calma". **No toca lógica.** |
| U2 | `src/lib/brand/palette.ts` + prueba, `src/lib/brand/brand-store.ts`, `index.html` (script temprano), `src/lib/session-sync.ts` (llama a `applyBranding` cuando cambia la versión), cierre de sesión (borrar caché) | O3 en el cliente. |
| U3 | `src/router.tsx` (rutas `configuracion` y `configuracion/:section`), `src/pages/configuracion/ConfiguracionPage.tsx`, `SettingsNav.tsx`, `SaveBar.tsx`, `useDirtyForm.ts`, `settings-spec.ts`, `src/layouts/DashboardLayout.tsx` (ítem del menú) | O2 y O9. |
| U4 | `src/pages/configuracion/sections/{Empresa,Apariencia,WhatsApp,Cargos,Trazabilidad,Seguridad}Section.tsx`, `src/lib/tracer-settings-groups.ts`, `src/components/PositionsList.tsx` (extraído de `AttendanceAdminPage.tsx:1743-1790`), `src/components/ui/StatusChip.tsx` | O3 (Apariencia), O4, O5. |
| U5 | `src/pages/AttendanceAdminPage.tsx` (pestaña `whatsapp` → `Navigate`; quitar de `PageTabs`; enlace en la cabecera) | Redirección de `?tab=whatsapp`. |
| U6 | `src/pages/DashboardHomePage.tsx` (tarjetas por tarea con los datos ya cargados) | Rediseño de Inicio. |
| U7 | `src/pages/RootPanelPage.tsx` (`TRACER_OPTIONS` + grupo "Fotos y lugares" con `locationsEnabled` y `watermark*`; inicializar con `tracerState`; chip "Apagada por la empresa") | O6 en la UI. |
| U8 (P2) | Klock `TrazabilidadPage.tsx` y `AcademiaPage.tsx` (enviar `brand:update` al cargar el iframe y al cambiar la marca, `targetOrigin` = origen verificado); Tracer `src/lib/host-bridge.ts` + `src/lib/brand.ts` (mapear a `--color-primary*`); Horarios `src/lib/turnos-bridge.ts` + `src/lib/brand.ts` (lista de orígenes de Klock, mapear a `--hz-primary*`) | O7 mínimo. |
| U9 | Capturas del arnés (§9.5) | Para la revisión del dueño. |

**Formato de `brand:update`:** `{ type: 'brand:update', v: 1, companyId, mode: 'light'|'dark', tokens: { light: BrandTokens, dark: BrandTokens } }` con `BrandTokens = { brand, brandHover, brandOn, brandText, brandSoft }`. Si `tokens` es `null`, se restablece.

**Orden sugerido:** U1 → U2 → U3 → U4 (Apariencia y Cargos primero; Trazabilidad cuando B4 esté listo) → U5 → U7 → U6 → U9 → U8 (si da tiempo).

### 12.3 Fuera de esta iteración

- Editar los datos legales de la empresa (nombre, NIT…) desde el admin.
- Modo claro/oscuro forzado por la empresa.
- Marca en los correos (Brevo) y en la página pública `/turno/:token`.
- Manifest, iconos y splash de la PWA por empresa.
- Asistente inicial (O12), alto contraste y tamaño de texto (O13), avisos de nuevas funciones (O14) y salud de WhatsApp avanzada (O11): solo se muestra el estado.
- Endurecer el rol en `PUT /trazabilidad/api/settings/features` (R6).
- Pasar los lectores crudos de `company_settings` al valor efectivo.
- Retención y TTL de `configAudit`.
- Lugares, tipos de operación, limpieza y Sheets desde Klock: se siguen gestionando en Tracer.
- Migrar todos los `status-badge` a `StatusChip`: solo Inicio y Configuración.
- Que el admin edite su propio rol o los permisos de otros admin (ADR 0006).
