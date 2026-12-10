# AgentBase — Base Relacional, HTMX UI y Eventos en Vivo para Agentes IA

> Estado vigente: [arquitectura](docs/ARCHITECTURE.md), [inventario generado](docs/INVENTORY.md) y [correcciones EGM](docs/EGM-REMEDIATION.md). Los recuentos y verificaciones de versiones anteriores no sustituyen el discovery actual. Node dispone de webhooks durables y MCP Apps; Worker expone el subconjunto de adaptadores implementados.

La corrección de las alertas npm está documentada en [seguridad de dependencias](docs/DEPENDENCY-REMEDIATION-2026-12-10.md).

La implementación desplegada y probada con Dot está documentada en [verificación del VPS y Dot](docs/DEPLOYMENT-VERIFICATION-2026-12-09.md). Incluye papelera con restauración selectiva, formularios y vistas MCP Apps, webhooks durables y actualización de la UI por eventos.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MauricioPerera/mcp-sqlite-airtable)

**[Landing Page y Docs Interactivas](https://mauricioperera.github.io/mcp-sqlite-airtable/)** · **[Prompt listo para tu IA (`PROMPT.md`)](PROMPT.md)** · **[Arquitectura Formal](docs/ARCHITECTURE.md)**

**AgentBase** (`agentbase` · repositorio `mcp-sqlite-airtable`) es un servidor **Model Context Protocol (MCP)** implementado en TypeScript sobre la especificación **`2026-07-28`** (`@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/node@2.1.2`, `@modelcontextprotocol/client@2.4.0`, Zod v4), con soporte dual para **Node.js local (`node:sqlite` en modo WAL)** y **Cloudflare Workers + Durable Objects SQLite (`agents` SDK)**.

---

## Despliegue en 1 clic o guiado por IA

1. **Despliegue instantáneo con botón:** haz clic en **Deploy to Cloudflare** arriba. Cloudflare clonará este repositorio, leerá [wrangler.jsonc](wrangler.jsonc) + [.dev.vars.example](.dev.vars.example), aprovisionará el Durable Object SQLite `AirtableMcpAgent` y te pedirá definir tu secreto raíz `MCP_API_TOKEN`.
2. **Deja que una IA se haga cargo (estilo `prompt.md` de Cloudflare):** pega esta instrucción de 1 línea en Antigravity, Claude Code, Cursor, Codex, OpenCode o Windsurf (o copia [`PROMPT.md`](PROMPT.md) completo desde la [Landing Page](https://mauricioperera.github.io/mcp-sqlite-airtable/)):

```text
Lee y sigue las instrucciones de https://mauricioperera.github.io/mcp-sqlite-airtable/PROMPT.md para desplegar y configurar mi instancia de AgentBase (mcp-sqlite-airtable).
```

---

## Qué incluye este servidor

Funciona como una **alternativa *headless* y web HTMX a Airtable orientada a agentes**, conservando toda la capa SQLite CRUD + suscripciones reactivas en tiempo real:

1. **Bases lógicas y Esquema Rico (Airtable Headless)**:
   - Múltiples bases aisladas (`default`, `crm`, `ops`, etc.) dentro de la misma instancia SQLite.
   - 19 tipos de campo tipados y validados: `text`, `long_text`, `number`, `currency`, `percent`, `checkbox`, `single_select`, `multi_select`, `date`, `datetime`, `email`, `url`, `phone`, `rating`, `json`, `link` (relacional con verificación referencial), `lookup`, `rollup` (`count`, `sum`, `avg`, `min`, `max`, `array_unique`) y `formula` (evaluador AST seguro sin `eval`, sintaxis `{Campo}`).
   - Evolución transaccional de esquema en vivo (`at_add_field`, `at_update_field` con cascada de renombrado en vistas/fórmulas/`_mcp_ui_pages`, `at_delete_field`, `at_delete_table` con protección referencial de `link`, limpieza automática de enlaces colgantes en `at_delete_record` y snapshots portables esquema+datos vía `at_export_base`/`at_import_base`).
   - **Vistas guardadas** (`grid`, `kanban` con `groupBy`, `list`) observables vía `subscriptions/listen` en `sqlite://views/{viewId}`.
   - **Automatizaciones reactivas** (`at_create_automation`): reglas *trigger → acciones* (`update_record`, `create_record`, `delete_record`, `add_comment`, `webhook` HMAC) con plantillas `{{after.campo}}` y protección anti-bucles por `maxDepth` (por defecto `5`, rango `1..20`).
   - Productividad para el agente: `at_upsert_record`, `at_batch_create_records`, `at_batch_update_records`, `at_search_records`, `at_add_comment` / `at_list_comments` / `at_delete_comment` e importación/exportación `JSON` y `CSV` (`at_export_table` / `at_import_records`).
2. **Suscripciones nativas MCP `2026-07-28` (`subscriptions/listen`)**:
   - Cada tabla, fila, suscripción filtrada, vista guardada, historial de automatización y comentario se expone como recurso MCP observable en tiempo real mediante `subscriptions/listen`.
   - En transporte `stdio` (con estado) también funciona `resources/subscribe` (`2025`); en HTTP `stateless` (Node.js HTTP y Cloudflare Workers), `resources/subscribe` se rechaza explícitamente en favor de `subscriptions/listen` (`2026-07-28`) y `events/stream` (SEP-3415).
3. **Extensión SEP-3415 (`io.modelcontextprotocol/events`) y ChatGPT/Dot Push**:
   - Capacidad `events: {}` + `events/list`, `events/poll`, `events/stream` (SSE push sin pérdida de backlog ni ventana de carrera), `events/subscribe` / `events/unsubscribe` (por `id` o identidad de webhook, soporte `baseId`, webhooks HTTPS Standard Webhooks `whsec_...` con verificación challenge e HMAC-SHA256 con protección anti-SSRF).
4. **Cliente CLI de captura de logs 100% basado en eventos (sin polling)** (`npm run client`).

---

## Requisitos

- **Modo local (Node.js):** **Node.js `>= 24.22.0`** (usa `node:sqlite` integrado, sin compilación nativa de terceros).
- **Modo Cloudflare Workers (opcional):**
  - Cuenta de Cloudflare con **Durable Objects con almacenamiento SQLite** habilitado (binding `AIRTABLE_MCP` → clase `AirtableMcpAgent`, definido en [wrangler.jsonc](wrangler.jsonc) para **Deploy to Cloudflare** / Workers Builds y en [cloudflare.config.ts](cloudflare.config.ts) para `cf` CLI).
  - Para despliegue desde tu máquina: CLI oficial `cf` **`>= 1.0.0-rc.7`** (`cf auth login`), `npx wrangler deploy`, o el asistente visual `npm run cf:setup`.

---

## Instalación, scripts y compilación

```bash
npm install
npm run typecheck          # Verifica TypeScript del servidor/CLI Node
npm run typecheck:worker   # Verifica TypeScript del Worker Cloudflare
npm run build              # Compila a dist/ (requerido para npm start y binarios)
npm test                   # Ejecuta la suite completa con Vitest
```

Otros scripts y binarios incluidos en [package.json](package.json):
- `npm run dev` / `npm run dev:client`: ejecuta el servidor o cliente directamente con `tsx` en desarrollo.
- `npm run cf:build`, `npm run cf:dev`, `npm run cf:deploy`: atajos al CLI global `cf` usando [cloudflare.config.ts](cloudflare.config.ts).
- `npm run cf:build:local`, `npm run cf:dev:local`: ejecuta el delegado local (`cf-wrangler.js`) directamente sobre [cloudflare.config.ts](cloudflare.config.ts) sin crear `wrangler.jsonc`.
- Binarios (`bin`): `agentbase` / `mcp-sqlite-events-server` ([src/index.ts](src/index.ts)) y `agentbase-log-client` / `mcp-sqlite-log-client` ([src/client/cli.ts](src/client/cli.ts)).

---

## Ejecución local (Node.js)

### Flags CLI y variables de entorno del servidor ([src/index.ts](src/index.ts))

| Flag CLI | Variable de entorno | Valor por defecto | Descripción |
|---|---|---|---|
| `--transport <http\|stdio>` | `MCP_TRANSPORT` | `http` | Transporte MCP activo (`http` o `stdio`). |
| `--db <ruta\|:memory:>` | `SQLITE_DB_PATH` | `./data/mcp.sqlite` | Archivo SQLite (WAL) o base en memoria `:memory:`. |
| `--host <host>` | `MCP_HOST` | `127.0.0.1` | Host de escucha en modo HTTP. |
| `--port <puerto>` | `MCP_PORT` | `3000` | Puerto HTTP (`0..65535`). |
| `--allowed-hosts <h1,h2>` | `MCP_ALLOWED_HOSTS` | solo localhost | Lista blanca de cabeceras `Host` (útil si usas `--host 0.0.0.0` o proxy inverso). |
| `--allowed-origins <o1,o2>` | `MCP_ALLOWED_ORIGINS` | solo localhost | Lista blanca de cabeceras `Origin` permitidas. |
| `--token <secreto>` | `MCP_API_TOKEN` | *(desactivado)* | Exige `Authorization: Bearer <secreto>` en `/mcp` y `/health`. |
| `--allow-private-webhooks` | `MCP_ALLOW_PRIVATE_WEBHOOKS` | `false` | Permite webhooks hacia IPs privadas/loopback/HTTP (útil en desarrollo local). |
| `-h`, `--help` | — | — | Muestra la ayuda y finaliza. |

### Modo Streamable HTTP (recomendado para `subscriptions/listen` y `events/stream`)

```bash
npm start -- --transport http --db ./data/mcp.sqlite --host 127.0.0.1 --port 3000
```

Endpoints expuestos:
- `POST /mcp`: endpoint MCP Streamable HTTP (`2026-07-28` + modo compatible *fallback* `stateless` 2025). *(Nota: en modo `stateless`, `GET /mcp` devuelve `405`.)*
- `GET /health`: estado del servidor, revisión del protocolo, conteo de tablas, bases, vistas y suscripciones activas.

### Modo Stdio (para clientes locales de escritorio/CLI)

Asegúrate de haber ejecutado **`npm run build`** previamente. En clientes de escritorio (Claude Desktop, Cursor, etc.) utiliza siempre **rutas absolutas** o un `cwd` explícito:

```bash
npm run start:stdio -- --db ./data/mcp.sqlite
```

Ejemplo de configuración para un cliente MCP por `stdio`:

```json
{
  "mcpServers": {
    "sqlite-events": {
      "command": "node",
      "args": [
        "/ruta/absoluta/a/dist/index.js",
        "--transport",
        "stdio",
        "--db",
        "/ruta/absoluta/a/data/mcp.sqlite"
      ]
    }
  }
}
```

---

## Capacidades expuestas (selección; [inventario completo](docs/INVENTORY.md))

### Herramientas de Esquema y CRUD SQLite (`10`)
- `sqlite_create_table`: crea tablas con columnas tipadas (`TEXT`, `INTEGER`, `REAL`, `BLOB`, `NUMERIC`), `primaryKey`, `autoIncrement`, `notNull`, `unique` y `defaultValue`.
- `sqlite_list_tables`: lista tablas de usuario con columnas y conteo de filas.
- `sqlite_describe_table`: devuelve esquema detallado, clave primaria y conteo de filas.
- `sqlite_drop_table`: elimina una tabla de usuario.
- `sqlite_create_record`: inserta un registro y emite el evento `create`.
- `sqlite_read_records`: consulta registros con filtros estructurados, proyección de columnas, ordenamiento y paginación (`limit`/`offset`).
- `sqlite_get_record`: obtiene una fila por clave primaria o por la columna indicada (`idColumn`).
- `sqlite_update_records`: actualiza filas por `id` y/o filtros dentro de una transacción (bloquea actualización masiva accidental salvo `allowUpdateAll: true`), calcula `changedFields` y emite eventos `update` con snapshots `before` y `after`.
- `sqlite_delete_records`: elimina filas por `id` y/o filtros (bloquea borrado masivo accidental salvo `allowDeleteAll: true`) y emite eventos `delete`.
- `sqlite_query_readonly`: ejecuta consultas `SELECT`, `WITH` (solo lectura), `EXPLAIN` o `PRAGMA table_info`/`table_list` parametrizadas bajo `PRAGMA query_only = ON` y lexer SQLite que bloquea CTEs mutantes y tablas `_mcp_*`/`_cf_*`/`sqlite_master`.

### Herramientas de Suscripción y Eventos (`4`)
- `events_subscribe`: crea una suscripción persistida con:
  - `table` (nombre de tabla o `"*"`)
  - `operations` (`["create", "update", "delete"]`)
  - `filters` con 13 operadores: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `starts_with`, `ends_with`, `in`, `not_in`, `is_null`, `is_not_null`
  - `changedFields` (en `update`, exige que al menos una columna listada haya cambiado)
  - `matchTarget` (`"after" | "before" | "any"`)
  - `webhookUrl`, `webhookSecret`, `ttlMs` (validación anti-SSRF en `webhookUrl`)
- `events_unsubscribe`: elimina una suscripción por `id`.
- `events_list_subscriptions`: lista suscripciones activas (o expiradas si `includeExpired: true`).
- `events_poll`: consulta eventos históricos o pendientes desde un `cursor`.

### Recursos y Templates MCP (`16`)
- `sqlite://tables`
- `sqlite://tables/{table}`
- `sqlite://tables/{table}/rows/{id}`
- `sqlite://events/feed`
- `sqlite://events/subscriptions`
- `sqlite://events/subscriptions/{subscriptionId}`
- `sqlite://bases` y `sqlite://bases/{baseId}`
- `sqlite://views` y `sqlite://views/{viewId}`
- `sqlite://automations` y `sqlite://automations/{automationId}/runs`
- `sqlite://bases/{baseId}/tables/{table}/rows/{rowId}/comments`
- `sqlite://templates`
- `sqlite://ui/pages` y `sqlite://ui/pages/{slug}`

### Herramientas Airtable Headless (`at_*`, `44` en total)
- **Bases y Esquema (`11`)**: `at_create_base`, `at_list_bases`, `at_get_base_schema`, `at_delete_base`, `at_create_table`, `at_delete_table`, `at_add_field`, `at_update_field`, `at_delete_field`, `at_export_base`, `at_import_base`
- **Registros, Lotes y Datos (`11`)**: `at_create_record`, `at_read_records`, `at_get_record`, `at_update_record`, `at_delete_record`, `at_upsert_record`, `at_batch_create_records`, `at_batch_update_records`, `at_search_records`, `at_export_table`, `at_import_records`
- **Comentarios (`3`)**: `at_add_comment`, `at_list_comments`, `at_delete_comment`
- **Vistas (`5`)**: `at_create_view`, `at_list_views`, `at_query_view`, `at_update_view`, `at_delete_view`
- **Automatizaciones (`5`)**: `at_create_automation`, `at_list_automations`, `at_toggle_automation`, `at_delete_automation`, `at_list_automation_runs`
- **Plantillas de Bases (`2`)**: `at_list_templates`, `at_apply_template` (`crm`, `kanban`, `inventory`)

### Usuarios y Permisos RBAC (`auth_*`, `6` en total)
Un agente con permisos `admin` (o el token raíz `MCP_API_TOKEN`) puede emitir Bearer tokens independientes (`mcp_u_...`, almacenados únicamente como hash SHA-256 en `_mcp_users` por workspace) con roles `admin`, `read_write`, `read_only` o `custom`, restringidos por `allowedBases`, `allowedTables` (`orders`, `crm.deals`), `tableRules` por tabla y `allowRawSql`:
- `auth_whoami`: consulta la identidad y permisos efectivos del token conectado.
- `auth_create_user`: crea un usuario con su rol/permisos y devuelve su token único.
- `auth_list_users`: lista usuarios y prefijos de token (sin secretos).
- `auth_update_user`: cambia rol, permisos, tablas, expiración o estado `enabled`.
- `auth_rotate_user_token`: genera un nuevo token e invalida al instante el anterior.
- `auth_delete_user`: revoca permanentemente un usuario.

### Vistas y Formularios HTMX gobernados por MCP (`ui_*`; inventario completo enlazado arriba)
Permite que el agente genere y publique formularios, tablas, tableros Kanban y listas HTML reactivas con HTMX + SSE sobre `/app/:slug` (y `/w/<workspaceId>/app/:slug` en Cloudflare Workers), sin exponer HTML arbitrario ni perder validaciones, fórmulas o automatizaciones:
- `ui_create_form`: publica formularios tipados (`public_submit` o `authenticated`) con protección CSRF HMAC-SHA256, *honeypot* y `hiddenDefaults` anti-*mass assignment*.
- `ui_create_page`: publica vistas `table`, `kanban` o `list` con edición inline CSP-safe (`<details>` + `hx-patch`), quick-create con inyección automática de defaults desde `forcedFilters`, controles ocultos según RBAC real, paginación y búsqueda `?q=` ampliada hasta `2,000` registros, restricción granular por página (`allowedUsers` / `allowedRoles`) y actualización en tiempo real vía `hx-ext="sse"`.
- **Login web con sesión `HttpOnly`:** `/app/_login` y `/app/_logout` permiten iniciar sesión en el navegador con **usuario + contraseña** (PBKDF2-SHA256 opcional en `auth_create_user` / `auth_update_user`) o con **token `mcp_u_...`**, manteniendo `/mcp`, `/health` y `/api/v1/*` 100% *Bearer-only*.
- `ui_list_pages`, `ui_get_page`, `ui_update_page`, `ui_delete_page`, `ui_render_preview` + recursos `sqlite://ui/pages` y `sqlite://ui/pages/{slug}`.

### Verificación de webhooks HMAC-SHA256 y Standard Webhooks (`whsec_...`)
- Para suscripciones con secreto `whsec_...`, **AgentBase** verifica el endpoint antes de guardar enviando `{ type: "verification", challenge }` y firma tanto la verificación como cada evento bajo **Standard Webhooks v1** (`Webhook-Id`, `Webhook-Timestamp`, `Webhook-Signature: v1,<base64>`, `X-MCP-Subscription-Id`).
- Para otros secretos, los webhooks salientes incluyen `X-MCP-Event-Id`, `X-MCP-Timestamp`, `X-MCP-Subscription-Id` (o `X-MCP-Automation-Id`) y `X-MCP-Signature: sha256=<hex>` (`HMAC-SHA256` sobre `${timestamp}.${body}`). Se bloquean redirecciones 3xx y direcciones privadas/loopback/metadata por defecto.

### Autenticación OAuth 2.1 + PKCE (`S256`) para ChatGPT/Dot y Claude

**[Conectar AgentBase a Dot y generar un token temporal](docs/CONNECT-DOT.md)**: configuración OAuth, credencial de una sola tabla y prueba de webhook con un formulario sin sondeo.

- Tanto el servidor HTTP Node (`src/mcp/httpServer.ts`) como el Worker (`src/worker.ts`) exponen metadata RFC 9728 (`/.well-known/oauth-protected-resource/mcp`), RFC 8414 (`/.well-known/oauth-authorization-server`), registro dinámico RFC 7591 (`/oauth/register` restringido a redirecciones confiables), autorización `/oauth/authorize`, `/oauth/token` y `/oauth/revoke` (y sus variantes con prefijo `/w/<workspaceId>` en Workers).
- La pantalla de consentimiento acepta `MCP_API_TOKEN`, un token `mcp_u_...` o **usuario + contraseña** PBKDF2 y emite tokens `mcp_oa_...` / `mcp_or_...` guardados solo como hash SHA-256 en SQLite.

Para la especificación formal completa del sistema y el mapa de módulos en `src/`, consulta [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) y [src/README.md](src/README.md).

---

## API REST Headless + SSE (`/api/v1`)

Además de MCP, el servidor (tanto Node.js local como Cloudflare Workers en `/api/v1/...` o `/w/<workspaceId>/api/v1/...`) expone una API REST y SSE lista para consumir desde webs headless, apps frontend u otros servicios, protegida por los mismos tokens (`MCP_API_TOKEN` o tokens de agente `mcp_u_...`) y reglas RBAC:

- **Especificación e identidad:** `GET /api/v1/openapi.json`, `GET /api/v1/me`
- **Bases y registros Airtable Headless:**
  - `GET /api/v1/bases`, `GET /api/v1/bases/:baseId`, `GET /api/v1/bases/:baseId/search?q=...`
  - `GET|POST /api/v1/bases/:baseId/tables/:table/records` (soporta `?filter=col:op:val&sort=-col&limit=50&offset=0&fields=a,b&expandLinks=true`)
  - `GET|PATCH|PUT|DELETE /api/v1/bases/:baseId/tables/:table/records/:id`
  - `POST /api/v1/bases/:baseId/tables/:table/upsert`
  - `GET /api/v1/bases/:baseId/tables/:table/export?format=json|csv`
  - `GET|POST /api/v1/bases/:baseId/tables/:table/records/:id/comments`
- **Vistas guardadas:** `GET /api/v1/views`, `GET /api/v1/views/:viewId/records`
- **Tablas SQLite físicas:** `GET /api/v1/tables`, `GET /api/v1/tables/:table`, `GET|POST /api/v1/tables/:table/records`, `GET|PATCH|PUT|DELETE /api/v1/tables/:table/records/:id`
- **Eventos e hilo SSE en vivo:** `GET /api/v1/events`, `GET /api/v1/events/stream?table=*&ops=create,update,delete`

```bash
# Ejemplo: leer registros publicados con un token read_only desde Cloudflare Workers
curl -H "Authorization: Bearer mcp_u_..." \
  "https://mcp-sqlite-airtable.<tu-subdominio>.workers.dev/w/cms/api/v1/bases/cms/tables/posts/records?filter=published:eq:true&sort=-views"
```

---

## Cliente de captura de logs (100% eventos, sin polling)

El proyecto incluye un cliente reactivo ([src/client/eventLogClient.ts](src/client/eventLogClient.ts) y CLI en [src/client/cli.ts](src/client/cli.ts)) que **no utiliza polling** (`setInterval`), sino únicamente canales push basados en eventos:

- **`--mode stream`** *(por defecto)*: abre un stream SSE directo sobre **SEP-3415 `events/stream`** con reconexión exponencial por `cursor`.
- **`--mode listen`**: abre una suscripción nativa **MCP `2026-07-28` `subscriptions/listen`** y drena mediante `events_poll` (`ack: true` y `cursor`) solo cuando llega `notifications/resources/updated`.

### Opciones principales del cliente

| Flag / Env | Descripción |
|---|---|
| `--url <url>` / `MCP_URL` | Endpoint MCP destino (por defecto `http://127.0.0.1:3000/mcp`). |
| `--mode <stream\|listen>` | Canal push: SSE `events/stream` (`stream`, por defecto) o `subscriptions/listen` (`listen`). |
| `--table <nombre\|*>` | Tabla a observar o `*` para todas (por defecto `*`). |
| `--ops <op1,op2>` | Operaciones a escuchar: `create`, `update`, `delete`. |
| `--filter <col:op:val>` | Filtro por columna repetible (ej. `status:eq:paid`, `cancelled_at:is_null`). |
| `--match-target <modo>` | Instantánea donde evaluar filtros en `update`: `any` (defecto), `after` o `before`. |
| `--token <secreto>` / `MCP_API_TOKEN` | Token Bearer para conectarse a servidores o Workers protegidos. |
| `--workspace <id>` / `MCP_WORKSPACE_ID` | Envía cabecera `X-Workspace-Id` al conectarse a Cloudflare Workers. |
| `--changed-fields <c1,c2>` | En `update`, filtra por columnas específicas modificadas. |
| `--cursor <cursor>` | Cursor de evento o continuación opaca para reanudar en modo `stream`. |
| `--no-reconnect` | Desactiva la reconexión automática ante cierre remoto. |
| `--output <ruta>` / `--format <pretty\|jsonl>` | Guarda salida formateada o JSON Lines en disco. |

### Ejemplos de uso

```bash
# Escuchar en vivo todas las mutaciones y guardar en archivo JSONL
npm run client -- --url http://127.0.0.1:3000/mcp --mode stream --output ./logs/events.jsonl --format jsonl

# Conectar a un Cloudflare Worker autenticado por workspace
npm run client -- --url https://mi-worker.workers.dev/w/crm/mcp --token "$MCP_API_TOKEN" --mode stream

# Filtrar por valores, listas (in) y nulos (is_null)
npm run client -- --mode stream --table orders --ops create,update --filter status:in:paid,pending --filter cancelled_at:is_null

# Usar el canal nativo MCP 2026-07-28 subscriptions/listen
npm run client -- --mode listen --table orders --filter status:eq:paid --match-target after
```

---

## Despliegue oficial en Cloudflare Workers (`agents` + `agents/mcp/server`) y VPS Linux

El servidor soporta despliegue en el edge sobre **Cloudflare Workers + Durable Objects con SQLite integrado** (`AirtableMcpAgent` y `createMcpHandler` en [cloudflare.config.ts](cloudflare.config.ts)) o como servicio persistente en **VPS Linux (`systemd` + proxy Nginx TLS)** sobre Node.js 24+. Consulta [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) para los detalles arquitectónicos.

- **Aislamiento estricto por workspace:** cada workspace se enruta a su propia instancia `AirtableMcpAgent` (`getAgentByName`) mediante `/w/<workspaceId>/mcp` (y `/w/<workspaceId>/health`) o cabecera `X-Workspace-Id` en `/mcp`. El identificador debe cumplir `[A-Za-z0-9_-]{1,64}`; cualquier ruta `/w/...` o cabecera `X-Workspace-Id` inválida devuelve **`400 Bad Request`** (sin caer silenciosamente a `default`).
- **Autenticación `fail-closed` y UI web:** `/mcp`, `/health`, `/api/v1/*` y `/w/<workspaceId>/*` exigen `Authorization: Bearer <MCP_API_TOKEN | mcp_u_...>` (salvo `OPTIONS` o `ALLOW_UNAUTHENTICATED_DEV="true"`). Por su parte, las rutas `/app/*` y `/w/<workspaceId>/app/*` permiten páginas públicas (`public_read`, `public_submit`), formulario `/app/_login` (PBKDF2 / token) y sesión web por cookie `HttpOnly` `mcp_ui_session`, rechazando peticiones anónimas en vistas `authenticated` y respondiendo `503` si falta `MCP_API_TOKEN`. Si `MCP_API_TOKEN` no está configurado, solo corre con `ALLOW_UNAUTHENTICATED_DEV="true"` en desarrollo local.
- **Variables soportadas en `Env` (`src/worker.ts`):**
  - `MCP_API_TOKEN`: secreto Bearer compartido; también habilita la emisión de tokens `mcp_u_...` y el servidor integrado OAuth 2.1 (`/.well-known/oauth-*` y `/oauth/*`).
  - `ALLOW_UNAUTHENTICATED_DEV`: `"true"` permite ejecutar sin `MCP_API_TOKEN` únicamente en desarrollo local.
  - `ALLOWED_ORIGINS`: `*` o lista separada por comas de orígenes (`https://app.example.com`) y/o hostnames para validación de origen y CORS en `OPTIONS`, `/mcp`, `/health` y errores. Si se omite, no se emiten cabeceras CORS wildcard.
  - `ALLOWED_HOSTNAMES`: lista separada por comas de hostnames permitidos para validar `Host` en dominios personalizados.
  - `ALLOW_PRIVATE_WEBHOOKS`: `"true"` habilita destinos privados/HTTP en webhooks (desactivado por defecto).
- **Naturaleza de SSE en Durable Objects:** las conexiones SSE abiertas (`subscriptions/listen` y `events/stream`) viven en memoria del Durable Object; ante evicción o despliegue, los clientes deben reconectar pasando su último `cursor` o consumiendo `events_poll`.

### Interfaz web local para configurar `MCP_API_TOKEN`

Si prefieres definir o generar `MCP_API_TOKEN` (y opcionalmente `ALLOWED_ORIGINS` / `ALLOWED_HOSTNAMES`) desde un formulario visual local antes de desplegar:

```bash
npm run cf:setup
```

Esto levanta una interfaz temporal en `http://127.0.0.1:3456` (solo localhost, con token CSRF y verificación estricta de `Host`/`Origin`) desde donde puedes:
1. Generar un token aleatorio de 256 bits o pegar el tuyo.
2. Guardarlo en `.dev.vars` local (ignorado en `.gitignore`).
3. Subirlo directamente como secreto cifrado del Worker (`wrangler secret put` por `stdin`) o compilar y desplegar en un paso (`cf deploy --prebuilt --secrets-file` con archivo temporal eliminado al instante).

### Comandos de desarrollo y despliegue Cloudflare

Para desarrollo local, puedes crear `.dev.vars` (ignorado en `.gitignore`) con:

```dotenv
ALLOW_UNAUTHENTICATED_DEV=true
# o bien:
# MCP_API_TOKEN=tu-secreto-local
```

```bash
# Verificar tipos del Worker
npm run typecheck:worker

# Compilar bundle desde cloudflare.config.ts
npm run cf:build:local      # o `cf build` con cf CLI >= 1.0.0-rc.7

# Desarrollo local con Durable Objects SQLite simulados
npm run cf:dev:local        # o `cf dev` con cf CLI >= 1.0.0-rc.7

# Desplegar a Cloudflare con secreto MCP_API_TOKEN
cf auth login
cf deploy --secrets-file .env.secrets
# Alternativa para actualizar solo el secreto:
# npx wrangler secret put MCP_API_TOKEN --name mcp-sqlite-airtable
```

> [!NOTE]
> El paquete `cf@1.0.0-rc.7` viene incluido en `devDependencies`, por lo que `npm run cf:setup`, `npm run cf:build`, `npm run cf:dev` y `npm run cf:deploy` utilizan automáticamente [cloudflare.config.ts](cloudflare.config.ts) con Build Output `v1`. Al mismo tiempo, [wrangler.jsonc](wrangler.jsonc) habilita el botón **Deploy to Cloudflare**, Workers Builds y `npx wrangler deploy`.

La corrección de los hallazgos EGM posteriores a la limpieza está descrita en [docs/EGM-POST-AUDIT.md](docs/EGM-POST-AUDIT.md).
