# ADR 0009: Marca por empresa con un color guardado y la paleta derivada en el cliente

- **Fecha:** 2026-12-13
- **Estado:** propuesta
- **Plan:** [../2026-12-13-configuracion-empresa-marca.md](../2026-12-13-configuracion-empresa-marca.md) (§3.1–3.2, §4.3–4.5, §6)

## Contexto

Klock tiene el violeta `#7C3AED` en dos sistemas de tokens (`--klock-primary*` y `--clr-purple*`) y repartido en el código: 44 literales, 18 `rgba(124,58,237,…)` y 32 tonos derivados. Tracer y Horarios usan azul. Se quiere un color por empresa que se vea en iPhone/Safari y Android, incluso sin conexión, sin parpadeo y con contraste WCAG.

## Decisión

1. **Se guarda un solo dato:** `companies.branding.primaryColor` (`#RRGGBB`), con `version` para concurrencia optimista (`PUT /settings/branding`, 409 `VERSION_CONFLICT`). El servidor no transforma el color.
2. **La paleta se deriva en el cliente** con funciones puras en sRGB y HSL (`src/lib/brand/palette.ts`), sin `color-mix` ni `oklch`. Ajusta la luminosidad hasta cumplir 4,5:1 para texto y 3:1 para componentes, en claro y en oscuro, e informa si tuvo que ajustar.
3. **Tokens `--brand-*`** en `klock-design-system.css`, con los valores de Klock por defecto. `--klock-primary*` y `--clr-purple*` pasan a ser alias. Los violetas fijos se sustituyen por tokens.
4. **Sin parpadeo:** `localStorage['klock-brand']` guarda el CSS ya calculado. El script temprano de `index.html` lo inyecta como `<style id="klock-brand">` después de comprobar sus caracteres, y actualiza `meta theme-color`. La caché se borra al cerrar sesión.
5. **Propagación:** `GET /auth/session` incluye `company.branding` sin el logo, y `session-sync` aplica el cambio en los demás dispositivos.
6. **Logo (P2):** solo PNG o JPG, ≤ 96 KB, reencodificado por canvas en el cliente y verificado por bytes mágicos en el servidor. Se guarda en la colección `company_logos`, fuera de `companies`, y se entrega como `data:` URL en `GET /companies/me/branding` con ETag.
7. **Tracer y Horarios (P2):** `postMessage` `brand:update` con los tokens ya calculados, origen verificado, `source === parent` y valores validados por expresión regular. Cada aplicación los mapea a sus variables.

## Alternativas

- **Guardar la paleta completa en el servidor:** obliga a migrar los datos si cambia el algoritmo, y no aporta nada porque el cálculo es determinista.
- **`color-mix()` / `oklch` en CSS:** no hay soporte suficiente en los iOS más viejos que usan los clientes.
- **Varios colores (primario, secundario, fondo):** más configuración significa más riesgo de contraste. Queda para más adelante.
- **Aplicar la marca con `style` en línea sobre `<html>`:** no distingue entre claro y oscuro. El `<style>` con selectores por `data-theme` sí.
- **SVG para el logo:** riesgo de XSS. Se descarta.

## Consecuencias

- Cualquier color da una interfaz legible. Los colores de estado (éxito, alerta, error) no dependen de la marca.
- El manifest, el splash de la PWA instalada y los SVG de `public/` siguen en violeta: son estáticos por build. Se documenta en la UI.
- Tracer y Horarios sin actualizar se quedan en azul, sin errores.
