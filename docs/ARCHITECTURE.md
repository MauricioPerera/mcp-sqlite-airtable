# Arquitectura y Especificación Formal

**Proyecto:** `mcp-sqlite-events-server`  
**Protocolo base:** Model Context Protocol (**MCP `2026-07-28`**) + Extensión **SEP-3415 (`io.modelcontextprotocol/events`)** + modo compatible (*fallback*) `stateless` `2025`  
**Runtimes:** Node.js `>= 24.0.0` (`node:sqlite` integrado, TypeScript ESM, Zod v4) y Cloudflare Workers + Durable Objects SQLite (`agents` SDK)

---

## 1. Propósito y Principios de Diseño

Este sistema ofrece una **alternativa *headless* a Airtable pensada para agentes de IA**, sin interfaz gráfica, respaldada por SQLite (modo WAL en Node.js local o almacenamiento SQLite síncrono en Cloudflare Durable Objects) y notificaciones reactivas en tiempo real:

1. **Un solo almacén SQLite por workspace, múltiples Bases lógicas:** cada Base (`default`, `crm`, `kanban`, `inventory`, etc.) aísla sus tablas, vistas, comentarios y automatizaciones. En Cloudflare Workers cada workspace obtiene su propio Durable Object aislado.
2. **Esquema rico y calculado sobre SQLite puro:** 19 tipos de campo (`currency`, `email`, `single_select`, `multi_select`, `link`, etc.), relaciones con integridad referencial, `lookup`, `rollup` y `formula` evaluadas por un parser AST seguro con sintaxis `{Campo}`.
3. **100% orientado a eventos (cero polling obligatorio):** toda mutación SQLite emite eventos post-commit hacia:
   - Streams nativos `subscriptions/listen` (`2026-07-28`) y, en transporte `stdio` con estado, `resources/subscribe` (`2025`). *(En HTTP `stateless` / Workers, `resources/subscribe` se rechaza explícitamente en favor de `subscriptions/listen` y `events/stream`.)*
   - Streams SSE `events/stream` (SEP-3415 con replay paginado sin ventana de carrera) y endpoints `events/poll` / `events/subscribe`.
   - Vistas guardadas afectadas (`sqlite://views/{viewId}`).
   - Automatizaciones reactivas con control anti-bucles (`maxDepth`, por defecto `5`, rango `1..20`).
   - Webhooks HTTPS firmados con `HMAC-SHA256`, cola con concurrencia acotada y protección anti-SSRF.

---

## 2. Diagrama de Arquitectura

```mermaid
flowchart TD
    Agent["Agente / Cliente MCP (2026-07-28)"] -->|"Node HTTP / Stdio"| NodeTransport["httpServer.ts / serveStdio"]
    Agent -->|"Cloudflare Edge (/w/id/mcp o /mcp)"| Worker["worker.ts: AirtableMcpAgent (Agent + createMcpHandler)"]
    LogClient["EventLogClient (CLI sin polling)"] -->|"SSE events/stream o subscriptions/listen"| Agent
    NodeTransport --> Server["McpServer + SEP-3415 Extension"]
    Worker --> Server
    Server -->|"34 herramientas at_* y 8 recursos"| Airtable["AirtableEngine (Bases, Vistas, Campos)"]
    Server -->|"14 herramientas núcleo y 6 recursos"| Store["SqliteStoreCore (SqlDriver)"]
    Store -->|"Node.js local"| NodeDrv["NodeSqliteDriver (node:sqlite WAL + SAVEPOINT)"]
    Store -->|"Cloudflare DO"| DoDrv["DurableObjectSqlDriver (ctx.storage.sql + transactionSync)"]
    Airtable -->|"Validación / Fórmulas / CSV"| FieldFormula["fieldEngine + formulaEngine"]
    Airtable -->|"Transacciones y DML/DDL"| Store
    Store -->|"Post-COMMIT DbEventRecord"| Hub["EventHub (InMemoryServerEventBus + Live + ServerNotifier)"]
    Store -->|"Listener post-COMMIT"| Airtable
    Airtable -->|"Evalúa vistas y reglas"| Auto["AutomationEngine (Anti-bucles maxDepth)"]
    Auto -->|"Acciones en cascada"| Airtable
    Auto -->|"Webhook HMAC (cola máx. 4)"| Webhook["webhookDispatcher (anti-SSRF)"]
    Hub -->|"notifications/resources/updated"| Server
    Hub -->|"ServerNotifier (mcpHandler.notify)"| Worker
    Hub -->|"notifications/events/event"| Server
    Hub -->|"Webhook HMAC (cola máx. 4)"| Webhook
```

---

## 3. Flujo Reactivo de Eventos (Sin Polling)

```mermaid
sequenceDiagram
    participant C as Cliente / Agente MCP
    participant M as McpServer (HTTP / Stdio / Worker)
    participant A as AirtableEngine
    participant S as SqliteStoreCore (SqlDriver)
    participant H as EventHub

    C->>M: subscriptions/listen (viewUri o subUri) o events/stream
    M-->>C: notifications/subscriptions/acknowledged o notifications/events/active
    alt Herramienta Airtable (at_create_record / at_update_record)
        C->>M: at_create_record
        M->>A: Validar tipos, links y serializar
        A->>S: withTransaction(SqlDriver.transaction -> DML + INSERT _mcp_events)
    else Herramienta SQLite directa (sqlite_update_records)
        C->>M: sqlite_update_records
        M->>S: withTransaction(SqlDriver.transaction -> DML + INSERT _mcp_events)
    end
    S->>H: Post-COMMIT: publishDbEvent(event, subscriptions)
    S->>A: Post-COMMIT: handleStoreEvent(event)
    A->>H: notifyResourceUpdated(viewUri) si la vista coincide
    A->>A: AutomationEngine evalúa triggers y ejecuta acciones (depth <= maxDepth)
    H-->>M: Publica en InMemoryServerEventBus / ServerNotifier / streams SSE
    M-->>C: Push inmediato (notifications/resources/updated o notifications/events/event)
```

---

## 4. Mapa de Módulos (`src/`)

| Módulo | Archivo | Responsabilidad |
|---|---|---|
| Contratos base | `src/types.ts` | Tipos y esquemas Zod v4 para CRUD, filtros, cursores base64url, eventos y suscripciones. |
| Contrato SQL | `src/db/sqlDriver.ts` | Interfaz agnóstica `SqlDriver`, `SqlParam`, `SqlRunResult` y lectura protegida `readOnlyAll`. |
| Driver Node.js | `src/db/nodeSqliteDriver.ts` | Implementación sobre `node:sqlite` (`WAL`, transacciones `BEGIN IMMEDIATE`, `SAVEPOINT` anidados y `PRAGMA query_only`). |
| Driver Cloudflare DO | `src/db/durableObjectSqlDriver.ts` | Implementación sobre `ctx.storage.sql` y `ctx.storage.transactionSync` de Durable Objects. |
| Seguridad SQL | `src/db/sqlSafety.ts` | Lexer SQLite de una sola pasada, constructor parametrizado `WHERE`, validación de identificadores y codificación `BLOB`/`ArrayBuffer`. |
| Núcleo SQLite | `src/db/sqliteStoreCore.ts` | Transacciones anidadas con buffer post-commit, límites `maxAffectedRows`, poda `_mcp_events`/`_mcp_subscriptions`, CRUD y bitácora. |
| Wrapper Node | `src/db/sqliteStore.ts` | Wrapper compatible para Node.js que instancia `SqliteStoreCore` con `NodeSqliteDriver`. |
| Filtros de eventos | `src/events/filterEngine.ts` | Evaluador de los 13 operadores, `changedFields`, `matchTarget` (`after`/`before`/`any`) y TTL. |
| Webhooks seguros | `src/events/webhookDispatcher.ts` | Validación anti-SSRF (`validateWebhookUrl`), cola acotada (`BoundedWebhookQueue`), `redirect: 'manual'` y firma `HMAC-SHA256`. |
| Bus de eventos | `src/events/eventHub.ts` | Distribución hacia `InMemoryServerEventBus`, `ServerNotifier` (`agents`), servidores `stdio` filtrados, listeners SSE y webhooks. |
| Tipos Airtable | `src/airtable/types.ts` | Esquemas Zod v4 de los 19 tipos de campo, vistas, comentarios y automatizaciones. |
| Motor de fórmulas | `src/airtable/formulaEngine.ts` | Lexer/Parser AST recursivo descendente (`{Campo}`, notación científica, manejo estricto de `null` en comparaciones) sin `eval`. |
| Motor de campos | `src/airtable/fieldEngine.ts` | Validación de campos ricos (incluyendo calendario real para `date`), hidratación de `link`/`lookup`/`rollup`/`formula` y CSV RFC-4180. |
| Automatizaciones | `src/airtable/automationEngine.ts` | Motor trigger-acción con validación de tablas/URLs, interpolación `{{after.*}}`, poda de runs y corte anti-bucles `maxDepth`. |
| Motor Airtable | `src/airtable/airtableEngine.ts` | Bases lógicas, DDL/lotes transaccionales, cascada de vistas, `upsert`, búsqueda/exportación paginada, comentarios e import/export. |
| Plantillas | `src/airtable/templates.ts` | Despliegue de bases listas (`crm`, `kanban`, `inventory`) con datos de ejemplo opcionales. |
| Extensión SEP-3415 | `src/mcp/eventsExtension.ts` | Implementación de `io.modelcontextprotocol/events` (`events/list`, `poll`, `stream` sin ventana de carrera, `subscribe`, `unsubscribe`). |
| Superficie Airtable | `src/mcp/airtableTools.ts` | Registro de las `34` herramientas `at_*` y `8` recursos/templates Airtable. |
| Servidor MCP | `src/mcp/createServer.ts` | Ensamblado de `McpServer`, registro de `14` herramientas núcleo + `6` recursos y manejo de `resources/subscribe`. |
| Transporte HTTP Node | `src/mcp/httpServer.ts` | Adaptador Node (`toNodeHandler`), validación `Host`/`Origin`, Bearer token opcional, timeouts SSE y `/mcp` + `GET /health`. |
| CLI Servidor | `src/index.ts` | Arranque en modo `http` o `stdio` con validación estricta de flags y variables de entorno. |
| Worker Cloudflare | `src/worker.ts` | Entrypoint `fetch` + `AirtableMcpAgent extends Agent` multi-workspace, autenticación fail-closed, CORS e integración `agents/mcp/server`. |
| Cliente de Logs | `src/client/eventLogClient.ts`, `src/client/logWriter.ts`, `src/client/cli.ts` | Cliente CLI 100% push (`stream` y `listen` con `events_poll ack:true`), reconexión automática, Bearer auth y salida `pretty`/`jsonl`. |

---

## 5. Modelo de Datos Interno en SQLite

Las tablas internas del sistema utilizan el prefijo `_mcp_`:

1. `_mcp_events`: bitácora secuencial (`seq`, `event_id`, `table_name`, `operation`, `row_id`, `before_json`, `after_json`, `changed_fields_json`, `created_at`) con poda automática por retención máxima (`maxEvents`, por defecto `50,000`).
2. `_mcp_subscriptions`: suscripciones filtradas persistentes con `last_seq`, `webhook_url`, `webhook_secret` y `expires_at` (purga automática de expiradas).
3. `_mcp_bases`: catálogo de bases lógicas (`default` creada automáticamente).
4. `_mcp_tables`: mapeo lógico `(base_id, slug)` hacia la tabla física (`<slug>` para `default`; `<baseId>__<slug>` para el resto).
5. `_mcp_fields`: definición de campos ricos, opciones JSON, orden y flags `required`/`is_unique`.
6. `_mcp_views`: vistas guardadas (`grid`, `kanban`, `list`) con `filters_json`, `sorts_json`, `visible_fields_json` y `group_by`.
7. `_mcp_automations`: reglas reactivas con `trigger_json`, `actions_json` y `max_depth` (por defecto `5`, rango `1..20`).
8. `_mcp_automation_runs`: auditoría de ejecuciones (`success`, `error`, `skipped_depth`) con poda (`1,000` por automatización) y borrado en cascada.
9. `_mcp_comments`: comentarios por `(base_id, table_slug, row_id)` (limpiados en cascada al borrar registro o base).

Las tablas de usuario creadas vía `AirtableEngine` incluyen automáticamente `id INTEGER PRIMARY KEY AUTOINCREMENT`, `created_at TEXT` y `updated_at TEXT`. Las restricciones `unique` se implementan mediante índices parciales con hash determinístico corto (`_idx_uniq_<sha256_24>`) para soportar nombres largos y `ALTER TABLE ... RENAME/DROP COLUMN`.

---

## 6. Capacidades de Datos, Fórmulas y Plantillas

### Tipos de campo soportados (19)
- **Escalares y texto:** `text`, `long_text`, `email`, `url`, `phone`, `date` (con validación real de calendario), `datetime`.
- **Numéricos y booleanos:** `number`, `currency`, `percent`, `rating` (`1..max`), `checkbox`.
- **Selección y estructurados:** `single_select`, `multi_select`, `json`.
- **Relacionales y virtuales:** `link` (simple o múltiple con validación referencial), `lookup`, `rollup` (`count`, `sum`, `avg`, `min`, `max`, `array_unique`) y `formula`.

### Sintaxis y funciones del motor de fórmulas (`15`)
- **Referencias a campos:** mediante llaves `{NombreCampo}` (o identificadores simples); acepta literales numéricos (incluyendo notación científica como `1e3`), strings, booleanos y `null`. Las comparaciones relacionales (`<`, `<=`, `>`, `>=`) con `null`/`undefined` evalúan siempre a `false`.
- **Funciones:** `IF`, `CONCAT`, `UPPER`, `LOWER`, `TRIM`, `LEN`, `ROUND`, `FLOOR`, `CEIL`, `ABS`, `MIN`, `MAX`, `SUM`, `COALESCE`, `IS_BLANK`.

### Operadores de filtro (`13`)
`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `starts_with`, `ends_with`, `in`, `not_in`, `is_null`, `is_not_null`.

### Plantillas de Bases incluidas (`3`)
- `crm`: `accounts`, `contacts`, `deals`, `activities` + `Pipeline Kanban` + automatización de cierre ganado.
- `kanban`: `sprints`, `tasks` + `Tablero Kanban` + alerta automática de tareas bloqueadas.
- `inventory`: `suppliers`, `products`, `restock_alerts` + vista `Stock Bajo` + creación automática de alertas de reposición.

---

## 7. Inventario Formal de la Superficie MCP

### A. Métodos SEP-3415 (`io.modelcontextprotocol/events`)
`events/list`, `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`.

### B. Herramientas MCP (`48` en total)
- **SQLite núcleo (`10`):** `sqlite_create_table`, `sqlite_list_tables`, `sqlite_describe_table`, `sqlite_drop_table`, `sqlite_create_record`, `sqlite_read_records`, `sqlite_get_record`, `sqlite_update_records`, `sqlite_delete_records`, `sqlite_query_readonly`.
- **Eventos núcleo (`4`):** `events_subscribe`, `events_unsubscribe`, `events_list_subscriptions`, `events_poll`.
- **Airtable — Bases y Esquema (`8`):** `at_create_base`, `at_list_bases`, `at_get_base_schema`, `at_delete_base`, `at_create_table`, `at_add_field`, `at_update_field`, `at_delete_field`.
- **Airtable — Registros y Productividad (`11`):** `at_create_record`, `at_read_records`, `at_get_record`, `at_update_record`, `at_delete_record`, `at_upsert_record`, `at_batch_create_records`, `at_batch_update_records`, `at_search_records`, `at_export_table`, `at_import_records`.
- **Airtable — Comentarios (`3`):** `at_add_comment`, `at_list_comments`, `at_delete_comment`.
- **Airtable — Vistas (`5`):** `at_create_view`, `at_list_views`, `at_query_view`, `at_update_view`, `at_delete_view`.
- **Airtable — Automatizaciones (`5`):** `at_create_automation`, `at_list_automations`, `at_toggle_automation`, `at_delete_automation`, `at_list_automation_runs`.
- **Airtable — Plantillas (`2`):** `at_list_templates`, `at_apply_template`.

### C. Recursos y Templates MCP (`14` en total)
- **Núcleo (`6`):** `sqlite://tables`, `sqlite://tables/{table}`, `sqlite://tables/{table}/rows/{id}`, `sqlite://events/feed`, `sqlite://events/subscriptions`, `sqlite://events/subscriptions/{subscriptionId}`.
- **Airtable (`8`):** `sqlite://bases`, `sqlite://bases/{baseId}`, `sqlite://views`, `sqlite://views/{viewId}`, `sqlite://automations`, `sqlite://automations/{automationId}/runs`, `sqlite://bases/{baseId}/tables/{table}/rows/{rowId}/comments`, `sqlite://templates`.

---

## 8. Seguridad y Verificación

- **Protección SQL:** lexer SQLite de una sola pasada que tokeniza comentarios y cadenas antes de inspeccionar palabras clave, bloqueo de CTEs mutantes (`WITH ... DELETE/UPDATE/INSERT`), prohibición de acceso SQL directo a `_mcp_*`, `_cf_*`, `sqlite_master`/`sqlite_schema` o TVFs `pragma_*`, parámetros preparados `?`, límites `maxAffectedRows` y ejecución bajo `PRAGMA query_only = ON` en `NodeSqliteDriver`.
- **Protección SSRF y firma de Webhooks:** `validateWebhookUrl` exige `https:` y bloquea loopback, rangos privados (IPv4/IPv6), metadata (`169.254.169.254`), credenciales embebidas y redirecciones 3xx (`redirect: 'manual'`), cancelando siempre `response.body` y limitando la concurrencia a `4` peticiones simultáneas (`BoundedWebhookQueue`). Para verificación del receptor:
  - Cabeceras: `X-MCP-Event-Id`, `X-MCP-Timestamp`, `X-MCP-Subscription-Id` (o `X-MCP-Automation-Id`) y `X-MCP-Signature: sha256=<hex>`.
  - Cálculo de firma: `HMAC-SHA256(secret, "${timestamp}.${body}")` en hexadecimal minúsculas.
- **Protección HTTP (Node.js y Cloudflare Workers):**
  - En Node.js (`src/mcp/httpServer.ts`): validación `Host` y `Origin` para `localhost` por defecto, configurable vía `StartHttpServerOptions` o flags CLI (`--allowed-hosts`, `--allowed-origins`), autenticación Bearer opcional (`--token` / `MCP_API_TOKEN`) con comparación en tiempo constante y `requestTimeout = 0` para streams SSE largos.
  - En Cloudflare Workers (`src/worker.ts`): política `fail-closed` (requiere `MCP_API_TOKEN` o `ALLOW_UNAUTHENTICATED_DEV="true"` explícito), comparación constante SHA-256 + `WWW-Authenticate: Bearer`, CORS reflejado estrictamente según `ALLOWED_ORIGINS` (sin wildcard implícito) y validación opcional de `ALLOWED_HOSTNAMES`.
- **Protección de ejecución:** parser de fórmulas sin `eval` y corte determinista de automatizaciones en cascada por `maxDepth`.
- **Suite de pruebas automatizada:** pruebas unitarias e integración E2E en `tests/` cubriendo seguridad SQL, webhooks anti-SSRF, Worker/DO multi-workspace, superficie completa `at_*`, plantillas, CLI/HTTP/Stdio y `EventLogClient`.

---

## 9. Despliegue Dual: Node.js Local y Cloudflare Workers

El acceso SQL está desacoplado mediante la interfaz `SqlDriver` (`src/db/sqlDriver.ts`):

- **Modo Node.js local (`src/index.ts`, `src/mcp/httpServer.ts`):** utiliza `NodeSqliteDriver` (`node:sqlite` en modo WAL con `SAVEPOINT` anidados y `PRAGMA query_only`) sobre HTTP (`/mcp`, `/health`) o `stdio`.
- **Modo Cloudflare Workers (`src/worker.ts`, `cloudflare.config.ts`):** utiliza `AirtableMcpAgent extends Agent` del paquete `agents` junto con `createMcpHandler` de `agents/mcp/server`:
  - `DurableObjectSqlDriver` (`src/db/durableObjectSqlDriver.ts`) delega en `ctx.storage.sql` y `ctx.storage.transactionSync`.
  - Cada workspace obtiene su propio Durable Object SQLite mediante `/w/<workspaceId>/mcp`, `/w/<workspaceId>/health` o cabecera `X-Workspace-Id` (validación estricta `[A-Za-z0-9_-]{1,64}` con respuesta `400` ante formato inválido).
  - `EventHub` propaga actualizaciones hacia `mcpHandler.notify` (`ServerNotifier`) y registra webhooks en `ctx.waitUntil`. Los streams SSE (`subscriptions/listen` y `events/stream`) viven en memoria mientras el DO está activo y se recuperan mediante reconexión con `cursor` o `events_poll` ante evicción/despliegue.
  - Soporta secreto `MCP_API_TOKEN` (Bearer fail-closed) y es compatible con `@cloudflare/workers-oauth-provider` para escenarios OAuth 2.1 multi-tenant.
