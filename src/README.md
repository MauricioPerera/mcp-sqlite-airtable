# `src/` — Mapa de Arquitectura del Código Fuente

Código fuente TypeScript (ESM, target `ES2023`) de **AgentBase** (`agentbase` / repo `mcp-sqlite-airtable`) para ejecución dual en **Node.js `>= 24.0.0`** y **Cloudflare Workers + Durable Objects SQLite**.

## Estructura de módulos (`40` archivos `.ts` en `10` directorios)

| Directorio / Archivo | Archivos | Responsabilidad principal | Documentación |
|---|---|---|---|
| `src/index.ts`, `src/types.ts`, `src/worker.ts` | 3 | Entrypoints Node CLI (`http`/`stdio`) y Cloudflare Worker (`AirtableMcpAgent`) + contratos globales `types.ts`. | Este documento |
| `src/db/` | 6 | Drivers SQL agnósticos (`NodeSqliteDriver`, `DurableObjectSqlDriver`), lexer/guardia SQL y núcleo transaccional `SqliteStoreCore`. | [src/db/README.md](db/README.md) |
| `src/events/` | 3 | Evaluador de 13 operadores de filtro, despacho seguro de webhooks HMAC-SHA256 anti-SSRF y `EventHub` multi-canal. | [src/events/README.md](events/README.md) |
| `src/airtable/` | 7 | Bases lógicas, 19 tipos de campo, fórmulas AST sin `eval`, automatizaciones con corte `maxDepth`, CSV, snapshots portables (`at_export_base`/`at_import_base`) y plantillas (`crm`, `kanban`, `inventory`). | [src/airtable/README.md](airtable/README.md) |
| `src/auth/` | 3 | RBAC multi-agente (`admin`, `read_write`, `read_only`, `custom`), tokens SHA-256 `mcp_u_*`, contraseñas PBKDF2-SHA256 y `AsyncLocalStorage`. | [src/auth/README.md](auth/README.md) |
| `src/api/` | 1 | API REST headless + OpenAPI 3.1 + SSE (`/api/v1/*` y `/w/<ws>/api/v1/*`) bajo control RBAC. | [src/api/README.md](api/README.md) |
| `src/ui/` | 4 | Formularios y vistas HTMX (`/app/*`, `/w/<ws>/app/*`), sesiones web `HttpOnly`, CSRF vinculado a sesión y SSE en vivo. | [src/ui/README.md](ui/README.md) |
| `src/mcp/` | 6 | Registro de 64 tools y 16 recursos MCP (`sqlite_*`, `events_*`, `at_*`, `auth_*`, `ui_*`), SEP-3415 y servidor HTTP Node. | [src/mcp/README.md](mcp/README.md) |
| `src/client/` | 3 | Cliente CLI de logs 100% orientado a eventos (`stream` SSE o `listen` MCP `subscriptions/listen`, sin polling). | [src/client/README.md](client/README.md) |
| `src/setup/` | 4 | Asistente web local (`npm run cf:setup`) en `127.0.0.1:3456` para configurar `.dev.vars` y secretos Cloudflare. | [src/setup/README.md](setup/README.md) |

## Contratos compartidos en `src/`

- **`src/types.ts`**: define `CrudOperationSchema`, `FilterOperatorSchema` (13 operadores), `FilterConditionSchema`, `MatchTargetSchema`, `ColumnDefinitionSchema`, `OrderBySchema`, `DbEventRecord`, `EventSubscription`, `EventOccurrence`, `TableInfo` y codificación de cursores `encodeCursor` / `decodeCursor` (Base64URL `{ seq }`).
- **`src/index.ts`**: CLI de servidor Node (`parseCliArgs` + `assertSafeHttpBindConfig` que bloquea bind HTTP no-loopback sin token salvo opt-in `ALLOW_UNAUTHENTICATED_DEV=true` + arranque `http` o `stdio` inicializando `SqliteStore`, `EventHub`, `AirtableEngine`, `AuthStore` y `UiStore`).
- **`src/worker.ts`**: entrypoint Worker (`default.fetch`) con `AirtableMcpAgent extends Agent<Env>`, aislamiento estricto por workspace (`/w/<workspaceId>/*` o `X-Workspace-Id` en `/mcp`/`/api/v1`/`/health`), validación `ALLOWED_HOSTNAMES` global, CORS reflejado según `ALLOWED_ORIGINS` y sonda SQLite read-only previa para evitar aprovisionamiento de DOs vacíos.
