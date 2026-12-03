# `src/ui/` — Formularios y Vistas HTMX Gobernadas por MCP

Motor web *server-rendered* con **HTMX 2.0.4 + SSE (`htmx-ext-sse 2.2.2`)** montado en `/app/*` (y `/w/<workspaceId>/app/*` en Workers), controlado por agente mediante herramientas `ui_*`.

## Archivos (`4`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `uiTypes.ts` | `UI_PAGE_SLUG_RE`, `UI_ACCENT_RE`, `UI_SAFE_REDIRECT_RE` (bloquea `//`, `/\`, `javascript:`), `CreateUiFormInputSchema`, `CreateUiPageInputSchema`, `UpdateUiPageInputSchema`, `UiPageRecord`, `UiRouterDeps`. |
| `uiStore.ts` | `UiStore`: administra `_mcp_ui_pages`, `_mcp_ui_meta` (`csrf_secret`) y `_mcp_ui_sessions` (`token_hash`, `principal_type`, `user_id`, `expires_at`, `secret_fp` migrado de forma segura), purga sesiones expiradas y prohíbe `allowedUsers`/`allowedRoles` fuera de `accessMode="authenticated"`. |
| `htmxRenderer.ts` | `escapeHtml`, `escapeAttr`, `loadLinkOptionsMap` (con filtrado RBAC por tabla destino), `renderLoginPage`, `renderIndexPage`, `renderFormFeedback`, `renderFormPage`, `renderInlineEditPanel` (`<details>` + `hx-patch` sin JS inline), `renderViewFragment` (botones condicionados por RBAC y paginador en tabla/lista/kanban), `renderViewPage`. CSP estricta sin JS inline (`script-src https://cdn.jsdelivr.net`), *honeypot* y contenedor `#ui-view-feedback`. |
| `htmxRouter.ts` | `UiHttpError`, `createCsrfToken`, `verifyCsrfToken` (HMAC vinculado a sesión/principal), `canAccessUiPage`, `resolveViewWritableFields`, `handleUiRequest`. Incluye límite de cuerpo en streaming (`256 KB` → `413`), comprobación `Origin`/`Sec-Fetch-Site`, redirección 302 en `/_login` si ya hay sesión, inyección de defaults `forcedFilters` en quick-create, búsqueda `?q=` paginada hasta `2,000` registros, *rate limiting* con `trustProxyHeaders` / `clientIp`, login asíncrono `authenticatePasswordAsync`, protección IDOR (`404` antes de `PATCH`/`DELETE`), bloqueo de columnas en `forcedFilters` / ocultas y SSE filtrado por tabla y `forcedFilters`. |
