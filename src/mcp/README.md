# `src/mcp/` — Superficie MCP (`64` Tools, `16` Recursos), SEP-3415 y HTTP Node

Capa de protocolo MCP (`2026-07-28`, fallback `stateless` `2025`) + extensión `io.modelcontextprotocol/events` y servidor HTTP Node.

## Archivos (`6`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `createServer.ts` | `createSqliteMcpServer`: ensambla `McpServer`, registra **10 tools `sqlite_*`**, **4 tools `events_*`**, **6 recursos base**, delega `sqlite_drop_table` hacia `airtable.deleteTable` en tablas físicas Airtable, rechaza `resources/subscribe` en HTTP stateless y adjunta SEP-3415, `auth_*`, `at_*` y `ui_*`. Exige alcance global sin restricciones para `events_subscribe` con `table="*"`. |
| `eventsExtension.ts` | `EVENTS_EXTENSION_ID`, `attachEventsExtension`: anuncia capacidad `events: {}` + `extensions` y expone handlers MCP `events/list` (`events` + `eventTypes`, `delivery: ['webhook']`), `events/poll`, `events/subscribe` (con resolución `baseId`, verificación Standard Webhooks `whsec_...` e ID determinístico), `events/unsubscribe` (por `{ id }` o identidad `{ name, arguments, delivery }`) y `events/stream` (SEP-3415 SSE con replay y cursor). |
| `airtableTools.ts` | `attachAirtableSurface`: registra **37 tools `at_*`** (incluyendo `at_delete_table`, `at_export_base` y `at_import_base`) y **8 recursos/templates** (`sqlite://bases*`, `sqlite://views*`, `sqlite://automations*`, `comments`, `templates`), validando `expandLinks`, `viewId` y automatizaciones wildcard/cross-base. |
| `authTools.ts` | `attachAuthTools`: registra **6 tools `auth_*`** (`auth_whoami`, `auth_create_user`, `auth_list_users`, `auth_update_user`, `auth_rotate_user_token`, `auth_delete_user`); gestión restringida a administradores globales. |
| `uiTools.ts` | `attachUiSurface`: registra **7 tools `ui_*`** (`ui_create_form`, `ui_create_page`, `ui_list_pages`, `ui_get_page`, `ui_update_page`, `ui_delete_page`, `ui_render_preview`) y **2 recursos** (`sqlite://ui/pages`, `sqlite://ui/pages/{slug}`), validando campos/vistas y notificando a `EventHub`. |
| `httpServer.ts` | `startHttpServer`: servidor `node:http` que expone OAuth 2.1 (`/.well-known/oauth-*`, `/oauth/*`), `/mcp`, `/health`, `/api/v1/*` y `/app/*`, acepta `MCP_API_TOKEN`, `mcp_u_...` y `mcp_oa_...` (con `WWW-Authenticate` RFC 9728), valida `Host`/`Origin` y `X-Forwarded-Proto: https` en loopback, pasa `clientIp` + `trustProxyHeaders` a la UI, elimina cabeceras internas falsificadas (`x-ui-base-path`, `x-api-base-path`, `x-oauth-prefix`), preserva múltiples `Set-Cookie` y desactiva `requestTimeout` para SSE. |
