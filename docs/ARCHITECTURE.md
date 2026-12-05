# AgentBase — Arquitectura y Especificación Formal

**Producto / Paquete:** **AgentBase** (`agentbase` · repositorio `mcp-sqlite-airtable`)  
**Protocolo base:** Model Context Protocol (**MCP `2026-07-28`**) + Extensión **SEP-3415 (`io.modelcontextprotocol/events`)** + *fallback* `stateless` `2025`  
**Superficies expuestas:** **64 herramientas MCP**, **16 recursos/templates**, **API REST OpenAPI 3.1 (`/api/v1/*`)**, **Vistas/Formularios HTMX (`/app/*`)** y **SSE en tiempo real**  
**Runtimes:** **Node.js `>= 24.0.0`** (`node:sqlite` WAL en local o VPS Linux) y **Cloudflare Workers + Durable Objects SQLite (`agents` SDK)**

---

## 1. Propósito y Principios de Diseño

Este sistema provee una **base de datos relacional estilo Airtable controlada por agentes de IA**, acompañada de una API REST *headless*, formularios/tableros HTMX servidos desde el mismo binario/Worker y un bus reactivo 100% basado en eventos:

1. **Un único SQLite por workspace, múltiples Bases lógicas:** cada Base (`default`, `crm`, `cms`, `inventory`, etc.) aísla sus tablas (`<slug>` en `default`, `<baseId>__<slug>` en el resto), vistas, comentarios y automatizaciones. En Cloudflare Workers cada workspace obtiene su propio Durable Object aislado (`/w/<workspaceId>/*` o `X-Workspace-Id` en rutas no-UI).
2. **Esquema rico y fórmulas AST sobre SQLite puro:** 19 tipos de campo (`text`, `long_text`, `currency`, `email`, `url`, `date`, `single_select`, `multi_select`, `link`, `lookup`, `rollup`, `formula`, etc.) sin `eval` y con validación referencial transaccional.
3. **RBAC multi-agente transversal (`_mcp_users`):** un único modelo de autorización gobierna las herramientas MCP, los recursos suscribibles, la API REST `/api/v1/*`, el HTML `/app/*` y los streams SSE usando el token raíz `MCP_API_TOKEN` o tokens independientes `mcp_u_...` (SHA-256) y contraseñas web PBKDF2-SHA256.
4. **100% orientado a eventos (cero polling obligatorio):** toda mutación SQLite emite eventos **post-COMMIT** hacia `subscriptions/listen` (`2026-07-28`), `events/stream` (SEP-3415 SSE), `/api/v1/events/stream`, `/app/:slug/events` (HTMX live swap), vistas `sqlite://views/{viewId}`, automatizaciones reactivas (`maxDepth`) y webhooks HTTPS firmados con `HMAC-SHA256`.

---

## 2. Diagrama de Arquitectura

```mermaid
flowchart TD
    MCPClient["Agentes IA (MCP 2026-07-28)"] -->|"HTTP / Stdio / Edge"| Runtime{"Entrypoint: index.ts / httpServer.ts / worker.ts"}
    Headless["Frontends / BFF / Curl"] -->|"/api/v1/* + SSE"| Runtime
    Browser["Navegador Web (Cookie / Token)"] -->|"/app/* (HTMX + SSE)"| Runtime
    LogClient["EventLogClient CLI"] -->|"events/stream o subscriptions/listen"| Runtime

    Runtime -->|"Resolve Principal (Bearer SHA-256 / Cookie mcp_ui_session)"| Auth["src/auth (AuthStore + AsyncLocalStorage)"]
    Runtime -->|"/api/v1/*"| Rest["src/api/restApi.ts (OpenAPI 3.1 + SSE)"]
    Runtime -->|"/app/*"| Ui["src/ui (htmxRouter + htmxRenderer + UiStore)"]
    Runtime -->|"/mcp"| Mcp["src/mcp/createServer.ts (64 Tools, 16 Resources, SEP-3415)"]

    Mcp --> AuthTools["auth_* (6) + ui_* (7)"]
    Mcp --> Airtable["AirtableEngine (37 at_*)"]
    Mcp --> Store["SqliteStoreCore (14 core)"]
    Rest --> Airtable
    Rest --> Store
    Ui --> Airtable
    Ui --> UiStore["UiStore (_mcp_ui_*)"]

    Airtable --> FieldFormula["fieldEngine + formulaEngine + templates"]
    Airtable --> Auto["AutomationEngine (maxDepth 1..20)"]
    Store --> Driver{"SqlDriver (src/db)"}
    Driver -->|"Node.js 24+"| NodeDrv["NodeSqliteDriver (WAL + PRAGMA query_only)"]
    Driver -->|"Cloudflare DO"| DoDrv["DurableObjectSqlDriver (ctx.storage.sql)"]

    Store -->|"Post-COMMIT DbEventRecord"| Hub["EventHub (Bus + ServerNotifier + SSE <=200)"]
    Hub -->|"HMAC-SHA256 (concurrencia max 4)"| Webhook["webhookDispatcher (anti-SSRF)"]
```

---

## 3. Flujo Reactivo Post-COMMIT (Sin Polling)

```mermaid
sequenceDiagram
    participant C as Cliente (MCP / REST / HTMX)
    participant E as Guardias RBAC & Validación
    participant A as AirtableEngine
    participant S as SqliteStoreCore (SqlDriver)
    participant H as EventHub

    C->>E: Mutación (at_create_record / PATCH REST / POST HTMX)
    E->>A: assertPermission(principal) + CSRF/IDOR/tipos
    A->>S: withTransaction(DML + INSERT _mcp_events)
    S-->>S: COMMIT transacción más externa (txDepth == 0)
    S->>H: publishDbEvent(event, subscriptions)
    S->>A: handleStoreEvent(event) -> vistas + AutomationEngine
    H-->>C: Push inmediato (subscriptions/listen, SSE REST/SEP-3415, HTMX sse:db_event, webhooks HMAC)
```

---

## 4. Mapa de Módulos (`src/` — `40` archivos `.ts` en `10` directorios)

| Directorio | Archivo(s) | Responsabilidad | Detalle |
|---|---|---|---|
| Raíz `src/` | `index.ts`, `types.ts`, `worker.ts` | CLI Node (`http`/`stdio`), esquemas Zod/cursores compartidos y Worker `AirtableMcpAgent` multi-workspace. | [src/README.md](../src/README.md) |
| `src/db/` | `sqlDriver.ts`, `nodeSqliteDriver.ts`, `durableObjectSqlDriver.ts`, `sqlSafety.ts`, `sqliteStoreCore.ts`, `sqliteStore.ts` | Abstracción `SqlDriver`, seguridad SQL (lexer + CTE/JOIN/schema guards), CRUD transaccional y `_mcp_events`. | [src/db/README.md](../src/db/README.md) |
| `src/events/` | `filterEngine.ts`, `webhookDispatcher.ts`, `eventHub.ts` | 13 operadores de filtro, despacho anti-SSRF HMAC-SHA256 y Standard Webhooks v1 `whsec_...` (`BoundedWebhookQueue`) + hub multicanal (`MAX_STREAM_LISTENERS = 200`). | [src/events/README.md](../src/events/README.md) |
| `src/airtable/` | `types.ts`, `formulaEngine.ts`, `fieldEngine.ts`, `automationEngine.ts`, `templates.ts`, `baseSnapshot.ts`, `airtableEngine.ts` | 19 tipos de campo, fórmulas AST sin `eval`, CSV seguro CWE-1236, vistas, automatizaciones `maxDepth`, snapshots `1.0` y 3 plantillas. | [src/airtable/README.md](../src/airtable/README.md) |
| `src/auth/` | `authTypes.ts`, `authStore.ts`, `authContext.ts`, `oauthServer.ts` | RBAC fail-closed (`admin`, `read_write`, `read_only`, `custom`), hashes SHA-256 + PBKDF2-SHA256, `AsyncLocalStorage` y servidor OAuth 2.1 + PKCE S256 / DCR. | [src/auth/README.md](../src/auth/README.md) |
| `src/api/` | `restApi.ts` | API REST `/api/v1/*`, OpenAPI 3.1 dinámico, paginación/filtros/CSV y SSE filtrado sin fuga de cursor. | [src/api/README.md](../src/api/README.md) |
| `src/ui/` | `uiTypes.ts`, `uiStore.ts`, `htmxRenderer.ts`, `htmxRouter.ts` | Formularios y vistas HTMX (`/app/*`), sesiones `HttpOnly`, CSRF vinculado a sesión, anti-IDOR y rate limiting. | [src/ui/README.md](../src/ui/README.md) |
| `src/mcp/` | `createServer.ts`, `eventsExtension.ts`, `airtableTools.ts`, `authTools.ts`, `uiTools.ts`, `httpServer.ts` | Registro de 64 tools y 16 recursos MCP, SEP-3415 y transporte HTTP Node endurecido. | [src/mcp/README.md](../src/mcp/README.md) |
| `src/client/` | `eventLogClient.ts`, `logWriter.ts`, `cli.ts` | Cliente CLI 100% push (`--mode stream` / `listen`) con reconexión por cursor y salida `pretty`/`jsonl`. | [src/client/README.md](../src/client/README.md) |
| `src/setup/` | `cloudflareOps.ts`, `uiHtml.ts`, `setupServer.ts`, `cli.ts` | Asistente web local (`127.0.0.1:3456`) para configurar `.dev.vars` y secretos Cloudflare por `stdin`. | [src/setup/README.md](../src/setup/README.md) |

---

## 5. Modelo de Datos Interno en SQLite (`17` tablas `_mcp_*`)

1. `_mcp_events`: bitácora secuencial (`seq`, `event_id`, `table_name`, `operation`, `row_id`, `before_json`, `after_json`, `changed_fields_json`, `created_at`) con poda por `maxEvents` (`50,000`).
2. `_mcp_subscriptions`: suscripciones filtradas persistentes con `last_seq`, `webhook_url`, `webhook_secret` y `expires_at`.
3. `_mcp_bases`: catálogo de bases lógicas (`default` creada automáticamente).
4. `_mcp_tables`: mapeo `(base_id, slug)` → tabla física (`<slug>` para `default`; `<baseId>__<slug>` para el resto).
5. `_mcp_fields`: definición tipada de columnas, `options_json`, orden, `required` e `is_unique`.
6. `_mcp_views`: vistas guardadas (`grid`, `kanban`, `list`) con `filters_json`, `sorts_json`, `visible_fields_json` y `group_by`.
7. `_mcp_automations`: reglas reactivas (`trigger_json`, `actions_json`, `max_depth` `1..20`).
8. `_mcp_automation_runs`: auditoría de ejecuciones (`success`, `error`, `skipped_depth`) con poda a `1,000` por regla.
9. `_mcp_comments`: hilos de comentarios por `(base_id, table_slug, row_id)`.
10. `_mcp_users`: usuarios RBAC multi-agente (`id`, `name`, `token_hash` SHA-256 único, `token_prefix`, `role`, `permissions_json`, `enabled`, `expires_at`, `password_hash` PBKDF2-SHA256 opcional).
11. `_mcp_ui_pages`: formularios y vistas HTML/HTMX (`id`, `slug`, `type`, `title`, `base_id`, `table_slug`, `access_mode`, `enabled`, `config_json`).
12. `_mcp_ui_meta`: metadatos UI incluyendo la llave `csrf_secret` HMAC persistente por workspace.
13. `_mcp_ui_sessions`: sesiones web del navegador (`token_hash` SHA-256, `principal_type`, `user_id`, `expires_at`, `created_at`, `secret_fp` de token raíz).
14. `_mcp_oauth_clients`: clientes OAuth 2.1 registrados vía RFC 7591 (`client_id`, `resource`, `metadata_json`, `client_secret_hash`).
15. `_mcp_oauth_pending`: solicitudes de consentimiento PKCE `S256` pendientes de validación de credenciales (`pending_id`, `code_challenge`, `expires_at`).
16. `_mcp_oauth_codes`: códigos de autorización OAuth de un solo uso vinculados a usuario/root (`code_hash`, `code_challenge`, `principal_type`, `user_id`, `secret_fp`).
17. `_mcp_oauth_tokens`: access/refresh tokens OAuth (`mcp_oa_...` / `mcp_or_...`) guardados únicamente como hash SHA-256 y revocados al deshabilitar/rotar usuario o `MCP_API_TOKEN`.

Las tablas creadas vía `AirtableEngine` incluyen `id INTEGER PRIMARY KEY AUTOINCREMENT`, `created_at TEXT` y `updated_at TEXT`. Las restricciones `unique` usan índices parciales determinísticos (`_idx_uniq_<sha256_24>`).

---

## 6. Datos, Fórmulas, Vistas y Plantillas

- **19 tipos de campo:** `text`, `long_text`, `number`, `currency`, `percent`, `checkbox`, `single_select`, `multi_select`, `date` (calendario real), `datetime`, `email`, `url`, `phone`, `rating`, `json`, `link`, `lookup`, `rollup` (`count`, `sum`, `avg`, `min`, `max`, `array_unique`) y `formula`.
- **15 funciones de fórmula (`formulaEngine.ts`):** `IF`, `CONCAT`, `UPPER`, `LOWER`, `TRIM`, `LEN`, `ROUND`, `FLOOR`, `CEIL`, `ABS`, `MIN`, `MAX`, `SUM`, `COALESCE`, `IS_BLANK`.
- **13 operadores de filtro:** `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `starts_with`, `ends_with`, `in`, `not_in`, `is_null`, `is_not_null`.
- **3 plantillas de Base:** `crm`, `kanban`, `inventory`.

---

## 7. Inventario Formal de la Superficie MCP (`64` Herramientas, `16` Recursos)

### A. Métodos SEP-3415 (`io.modelcontextprotocol/events`)
`events/list`, `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`.

### B. Herramientas MCP (`64` en total)
- **SQLite núcleo (`10`):** `sqlite_create_table`, `sqlite_list_tables`, `sqlite_describe_table`, `sqlite_drop_table`, `sqlite_create_record`, `sqlite_read_records`, `sqlite_get_record`, `sqlite_update_records`, `sqlite_delete_records`, `sqlite_query_readonly`.
- **Eventos núcleo (`4`):** `events_subscribe`, `events_unsubscribe`, `events_list_subscriptions`, `events_poll`.
- **Airtable — Bases y Esquema (`11`):** `at_create_base`, `at_list_bases`, `at_get_base_schema`, `at_delete_base`, `at_create_table`, `at_delete_table`, `at_add_field`, `at_update_field`, `at_delete_field`, `at_export_base`, `at_import_base`.
- **Airtable — Registros y Productividad (`11`):** `at_create_record`, `at_read_records`, `at_get_record`, `at_update_record`, `at_delete_record`, `at_upsert_record`, `at_batch_create_records`, `at_batch_update_records`, `at_search_records`, `at_export_table`, `at_import_records`.
- **Airtable — Comentarios (`3`):** `at_add_comment`, `at_list_comments`, `at_delete_comment`.
- **Airtable — Vistas (`5`):** `at_create_view`, `at_list_views`, `at_query_view`, `at_update_view`, `at_delete_view`.
- **Airtable — Automatizaciones (`5`):** `at_create_automation`, `at_list_automations`, `at_toggle_automation`, `at_delete_automation`, `at_list_automation_runs`.
- **Airtable — Plantillas (`2`):** `at_list_templates`, `at_apply_template`.
- **RBAC y Usuarios (`6`):** `auth_whoami`, `auth_create_user`, `auth_list_users`, `auth_update_user`, `auth_rotate_user_token`, `auth_delete_user`.
- **Vistas y Formularios HTMX (`7`):** `ui_create_form`, `ui_create_page`, `ui_list_pages`, `ui_get_page`, `ui_update_page`, `ui_delete_page`, `ui_render_preview`.

### C. Recursos y Templates MCP (`16` en total)
- **Núcleo (`6`):** `sqlite://tables`, `sqlite://tables/{table}`, `sqlite://tables/{table}/rows/{id}`, `sqlite://events/feed`, `sqlite://events/subscriptions`, `sqlite://events/subscriptions/{subscriptionId}`.
- **Airtable (`8`):** `sqlite://bases`, `sqlite://bases/{baseId}`, `sqlite://views`, `sqlite://views/{viewId}`, `sqlite://automations`, `sqlite://automations/{automationId}/runs`, `sqlite://bases/{baseId}/tables/{table}/rows/{rowId}/comments`, `sqlite://templates`.
- **HTMX UI (`2`):** `sqlite://ui/pages`, `sqlite://ui/pages/{slug}`.

---

## 8. Seguridad y Endurecimiento Arquitectónico

1. **RBAC Fail-Closed y Aislamiento:** `allowedBases: []` y `allowedTables: []` deniegan todo por defecto; `auth_*` exige administrador global sin restricciones (`isGlobalAdminPrincipal`); `events_subscribe` con `table="*"` y automatizaciones con `trigger.table="*"` exigen alcance sin restricciones de `tableRules` (`hasUnrestrictedTableScope`); expansión `expandLinks` y `/export?viewId=...` validan pertenencia y permiso de lectura en tablas destino.
2. **Guardia SQL (`extractSqlReferencedTables`):** lexer de una sola pasada sin AST externo que rechaza tablas `_mcp_*`/`_cf_*`/`cf_agent*`/`sqlite_*`/`pragma_*`, esquemas fuera de `main`/`temp`, sombreado de CTEs calificados (`main.tabla`), `TRIM/EXTRACT(... FROM ...)` falsos positivos y *comma-joins* tras subconsultas, funciones de tabla (`json_each`), `NOT INDEXED`, `INDEXED BY` o cadenas `JOIN ... ON/USING`.
3. **Criptografía, OAuth 2.1 y Sesiones Web:** tokens `mcp_u_*`, `mcp_oa_*` y `mcp_or_*` guardados solo como hash SHA-256; OAuth 2.1 con PKCE `S256`, DCR limitado a `redirect_uris` confiables (`chatgpt.com`, `claude.ai`, `claude.com`, `localhost`/`127.0.0.1`) y metadata RFC 9728/8414; contraseñas web con `pbkdf2_sha256` (`100,000` iteraciones, verificación asíncrona con balanceo temporal dummy si falta la cuenta); sesiones web en `_mcp_ui_sessions` y tokens/códigos en `_mcp_oauth_*` revocados al instante al rotar token, cambiar contraseña/rol/permisos, deshabilitar usuario o rotar `MCP_API_TOKEN` (`secret_fp`).
4. **Endurecimiento HTMX & REST (`/app/*` y `/api/v1/*`):**
   - Protección IDOR (`404` antes de `PATCH`/`DELETE`), bloqueo de columnas usadas en `forcedFilters` y campos ocultos, proyección de `visibleFields` previa a `?q=`.
   - CSRF HMAC vinculado a sesión/principal + validación `Origin`/`Sec-Fetch-Site`, *rate limiting* acotado en `_login` y `public_submit`, lectura de cuerpo en streaming con tope (`256 KB` UI / `1 MB` REST), neutralización CSV `CWE-1236` (`'`), validación estricta de `redirectUrl` (`HTTP 303` fuera de HTMX) y CSP sin JS inline.
   - Sin fuga de secuencia global (`cursor`) ni sondeo de tablas no autorizadas en `events_poll` / `/api/v1/events` / `/api/v1/bases/:id/search`.
5. **Webhooks Anti-SSRF:** `https:` estricto, bloqueo loopback/privados IPv4/IPv6/metadata, `redirect: 'manual'` y firma `HMAC-SHA256`.

---

## 9. Despliegue Triple: Node Local, VPS Linux y Cloudflare Workers

- **Local (`src/index.ts` + `src/mcp/httpServer.ts`):** `NodeSqliteDriver` (`WAL`) por `--transport http` o `--transport stdio`.
- **VPS Linux (`systemd` + `Nginx` TLS):** servicio Node HTTP persistente (`127.0.0.1:3000`, `MCP_ALLOWED_HOSTS` y proxy Nginx inverso HTTPS con proxy buffering desactivado para SSE en `/mcp`, `/api/v1/events/stream` y `/app/*/events`).
- **Cloudflare Workers (`src/worker.ts`, `wrangler.jsonc` / `cloudflare.config.ts`):** `AirtableMcpAgent extends Agent` + `DurableObjectSqlDriver`. Aplica `ALLOWED_HOSTNAMES` globalmente, soporta rutas OAuth con prefijo `/w/<ws>/...`, rechaza `X-Workspace-Id` en rutas `/app`, evita aprovisionar DOs vacíos ante sondas anónimas `/w/<ghost>/app` o tokens `mcp_u_*`/`mcp_oa_*` falsos antes de inicializar el esquema, e inyecta `x-ui-base-path`, `x-api-base-path` y `x-oauth-prefix` eliminando cabeceras externas equivalentes.
