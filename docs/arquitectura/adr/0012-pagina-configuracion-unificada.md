# ADR 0012: Página Configuración unificada con lista y detalle, y redirección de `?tab=whatsapp`

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§2.2–2.3, §6.5–6.6, §7.1)

## Contexto

Los ajustes están repartidos: WhatsApp es una pestaña de Gestión (`AttendanceAdminPage.tsx:998-1006,1252-1262`), los cargos están en "Cargos y sedes", la trazabilidad solo está en Tracer, y los ajustes de `CompanySettings` (jornada, recargos, biometría) **no tienen UI**. `AttendanceAdminPage.tsx` tiene 2636 líneas. Los supervisores con `whatsapp-turnos` usan hoy la pestaña de WhatsApp.

## Decisión

1. Rutas `/dashboard/configuracion` y `/dashboard/configuracion/:section`, con las secciones Empresa, Apariencia, WhatsApp, Cargos y permisos, Trazabilidad, y Seguridad y datos. En escritorio hay navegación lateral; en móvil, lista y detalle con su propia URL (el botón atrás funciona).
2. **Visibilidad:** lo que el root no activó se oculta, tanto las secciones como los campos. Los supervisores con `whatsapp-turnos` ven Configuración solo con WhatsApp.
3. Barra de guardado común (cambios sin guardar, descartar, `useBlocker` y `beforeunload`) en las secciones con formulario. WhatsApp conserva su botón propio, porque `WhatsAppConfigSection` se reutiliza sin cambios.
4. `?tab=whatsapp` de Gestión se queda como id válido, pero renderiza `<Navigate replace>` a `/dashboard/configuracion/whatsapp`.
5. Se extrae de `AttendanceAdminPage` solo lo que se reutiliza (`PositionsList`). No se parte el archivo en esta tanda.
6. No hay guardado sin conexión: el botón se deshabilita y lo editado se conserva en memoria.

## Alternativas

- **Añadir pestañas a Gestión:** acumula aún más en un archivo gigante y mezcla operación diaria con configuración.
- **Página solo para admin:** los supervisores perderían WhatsApp.
- **Autoguardado como en Tracer:** con validaciones y rangos, los errores a mitad de escritura confunden. La barra explícita es el patrón de Polaris y de iOS.
- **Atenuar lo no incluido ("No incluido en tu plan"):** el producto decidió ocultarlo.

## Consecuencias

- Un único lugar para la configuración, con enlaces estables por sección.
- Los enlaces viejos a `?tab=whatsapp` siguen funcionando.
- La edición de cargos sigue en Gestión, enlazada desde Configuración. Unificarla queda para otra iteración.
