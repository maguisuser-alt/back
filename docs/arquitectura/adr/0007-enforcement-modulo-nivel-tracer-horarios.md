# ADR 0007: Hacer cumplir módulo y nivel en Tracer y Horarios, en el canje de token y por petición, solo con overrides explícitos

- **Fecha:** 2026-12-12
- **Estado:** propuesta
- **Plan:** [../2026-12-12-turnos-solicitudes-permisos.md](../2026-12-12-turnos-solicitudes-permisos.md)
- **Depende de:** [ADR 0006](0006-permisos-por-usuario-overrides.md)

## Contexto

- **Tracer** canjea el JWT de Klock en `POST /trazabilidad/api/auth/exchange` (`trazabilidad/routes/auth.ts:51-93`). Solo comprueba la firma y que la empresa y el usuario estén activos.
  - Su token HMAC no lleva `userId` (`trazabilidad/lib/auth.ts:89-97`) y dura hasta 7 días.
  - Si el canje responde con cualquier 4xx, el front vuelve a `POST /auth/session` (flujo antiguo, sin credenciales). Ese flujo sigue encendido en producción (`render.yaml:59-60`).
- **Horarios** abre la sesión con `POST /academia/api/auth/embed` (con el JWT de Klock) o con `POST /academia/api/auth/login` (documento y PIN, para empleados vinculados por `externalUserId`). **Ninguno de los dos comprueba el módulo `academia` de Klock.** Sus tokens duran 8 h.
- Los **niveles por defecto** de hoy dan `view` en `trazabilidad` a los operativos (`turnos/lib/access.ts:172-173`), y ellos escriben en Tracer a diario. Además, los docentes de Horarios suelen ser operativos sin el módulo `academia` en su cargo y entran por PIN.

Exigir "módulo y nivel efectivos" a todos rompería la operación de inmediato.

## Decisión

1. **Solo se exige lo explícito.** `productAccess(user, m)` para `m ∈ {trazabilidad, academia}`:
   - Si el usuario es admin, no tiene overrides o `m` no aparece en `deny` ni en `levels`: `enforced:false`. Comportamiento de hoy.
   - Si `m` está en `deny` o `levels[m]='none'`: denegado.
   - En otro caso: permitido con `levels[m]`.
2. **En el canje:**
   - El exchange de Tracer, el embed de Horarios y el login de Horarios (solo usuarios vinculados, después de validar el PIN) responden `403 MODULE_DENIED` si está denegado.
   - Devuelven `accessLevel` (`view | edit | full`; `edit` si no se exige).
   - La sesión de Tracer incorpora los claims firmados opcionales `uid` y `lvl`.
3. **Por petición** (revocación en ≤ 15 s sin esperar a que el token caduque):
   - Tracer: middleware `requireModuleAccess('trazabilidad')` en `protectedRoute`, para sesiones verificadas **con `uid`**.
   - Horarios: dentro de `requireAuth`, para usuarios con `externalUserId`.
   - Ambos usan `getKlockProductAccess(turnosUserId)`, con caché de 15 s y falla abierta si la base no responde (igual que `requireAuth` hoy).
   - Si está denegado: `403 MODULE_DENIED`. Si el nivel es `view` y el método no es GET, HEAD ni OPTIONS: `403 READ_ONLY`.
4. **Fronts, lo mínimo:**
   - Tracer no vuelve al flujo antiguo ante `MODULE_DENIED`. Tracer y Horarios guardan `accessLevel` y bloquean las escrituras en el cliente cuando el nivel es `view`, antes de la cola offline, que descarta los 4xx.
5. **Kill switch** `KLOCK_ACCESS_ENFORCEMENT=false`: desactiva solo esta comprobación.

## Alternativas

- **Exigir los módulos y niveles efectivos a todos:** rompe a los operativos en Tracer y a los docentes en Horarios. Se descarta.
- **Solo en el canje** (sin middleware): un `deny` tardaría hasta 7 días en Tracer y 8 h en Horarios. Insuficiente.
- **Poner el nivel solo dentro del token** (sin consulta): igual de lento para revocar, y además los tokens viejos no lo traen.
- **Apagar ya el flujo antiguo de Tracer:** cierra R1, pero puede dejar sin acceso a quien abre Tracer fuera de Klock. Necesita medirse en los logs primero, y queda para la siguiente tanda.
- **Exigir que la empresa tenga el módulo para todos:** es un cambio de comportamiento para empresas que hoy usan Tracer sin el módulo activo. Queda fuera de alcance.

## Consecuencias

- Los usuarios sin overrides no notan nada (CA-08).
- **Límite conocido (R1):** mientras `TRAZABILIDAD_LEGACY_SESSION=true`, un `deny` de Tracer bloquea el uso normal desde Klock, pero **no es una barrera contra alguien que llame al flujo antiguo a propósito**. Se recomienda apagarlo en la siguiente tanda.
- **Límite conocido (R2):** los tokens de Tracer anteriores al despliegue (sin `uid`) no se comprueban hasta que caducan.
- Coste: como máximo 3 lecturas puntuales a Mongo por usuario cada 15 s en cada servidor.
- Cuando se quiera exigir nivel en más módulos (H11), se reutilizan `productAccess` y `getKlockProductAccess`.
