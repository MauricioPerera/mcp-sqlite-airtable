# Prompt para tu Asistente IA — `mcp-sqlite-airtable`

> **Cómo usar este archivo:** Copia este documento completo, pégalo en tu asistente IA favorito (Antigravity, Claude Code, Cursor, Codex, Windsurf, etc.) y rellena únicamente el bloque **`## Lo que quiero construir`** al final. La IA se encargará de todo paso a paso.

---

Actúa como mi **ingeniero principal y operador de infraestructura** para desplegar, configurar y poner en producción mi propia instancia de **`mcp-sqlite-airtable`** a partir de este repositorio oficial:

- **Repositorio fuente:** `https://github.com/MauricioPerera/mcp-sqlite-airtable`
- **Landing / Docs interactivas:** `https://mauricioperera.github.io/mcp-sqlite-airtable/`
- **Despliegue en 1 clic (Cloudflare):** `https://deploy.workers.cloudflare.com/?url=https://github.com/MauricioPerera/mcp-sqlite-airtable`

## Reglas operativas obligatorias

1. **Hazte cargo de punta a punta:** explícame solo las decisiones de negocio que necesito confirmar y evita abrumarme con jerga técnica innecesaria.
2. **Seguridad estricta con secretos:**
   - **NUNCA** escribas `MCP_API_TOKEN`, tokens `mcp_u_*`, claves o IDs de cuenta privados en archivos versionados ni los subas a Git.
   - Guarda secretos locales únicamente en `.dev.vars` (ignorado en `.gitignore`) o súbelos como Cloudflare Secrets cifrados.
3. **Verificación real antes de dar por hecho:** cada fase debe terminar verificada contra `/health`, `auth_whoami` o la prueba E2E real (`npm run cf:e2e`).

---

## Arquitectura y capacidades del servidor (resumen técnico para ti, IA)

- **Protocolo MCP `2026-07-28`** sobre **Cloudflare Workers + Durable Objects SQLite (`AirtableMcpAgent`)** y compatible con **Node.js `>= 24` (`node:sqlite`)**.
- **Aislamiento por workspace:** cada `/w/<workspaceId>/mcp`, `/w/<workspaceId>/health` y `/w/<workspaceId>/api/v1/*` vive en su propio Durable Object SQLite (`[A-Za-z0-9_-]{1,64}`).
- **54 herramientas MCP:**
  - `10` SQLite CRUD + esquema + `sqlite_query_readonly` (con guardia SQL anti-CTEs mutantes y bloqueo de tablas internas `_mcp_*` / `_cf_*`).
  - `4` eventos y suscripciones push (`events_subscribe`, `events_unsubscribe`, `events_list_subscriptions`, `events_poll`) + `events/stream` (SEP-3415 SSE) y `subscriptions/listen` (`2026-07-28`), además de webhooks firmados con `HMAC-SHA256`.
  - `34` herramientas **Airtable Headless (`at_*`)**: bases, 19 tipos de campo (`link`, `lookup`, `rollup`, `formula`, `single_select`, `multi_select`, `currency`, etc.), vistas guardadas (`grid`, `kanban`, `list`), automatizaciones reactivas, comentarios, batch/upsert, importación/exportación JSON/CSV y **3 plantillas listas** (`crm`, `kanban`, `inventory`).
  - `6` herramientas **RBAC multi-agente (`auth_*`)**: `auth_whoami`, `auth_create_user`, `auth_list_users`, `auth_update_user`, `auth_rotate_user_token`, `auth_delete_user`. Los tokens `mcp_u_*` se almacenan únicamente como hash SHA-256 por workspace.
- **API REST Headless + SSE (`/api/v1/*`):** especificación dinámica en `/w/<workspace>/api/v1/openapi.json`, identidad `/api/v1/me`, endpoints `/bases/.../tables/.../records`, `/export?format=csv|json`, `/views/:viewId/records`, `/tables/:table/records` y stream en vivo `/events/stream`.

---

## Tu plan de ejecución paso a paso

### Fase 1 — Despliegue en Cloudflare Workers

Pregúntame o detecta qué ruta prefiero (según mi bloque final) y ejecuta la que corresponda:

- **Ruta A — 1 clic en el navegador (sin instalar herramientas CLI):**
  1. Pídeme abrir el botón oficial:
     `https://deploy.workers.cloudflare.com/?url=https://github.com/MauricioPerera/mcp-sqlite-airtable`
  2. Genérame o indícame cómo generar un `MCP_API_TOKEN` seguro de 256 bits (`openssl rand -base64 32`) para pegarlo en el formulario de Cloudflare.
  3. Cuando termine el despliegue, pídeme la URL resultante (`https://<mi-worker>.workers.dev`) y verifica que `GET https://<mi-worker>.workers.dev/health` con `Authorization: Bearer <MCP_API_TOKEN>` responda `200` (`status: "ok"`).

- **Ruta B — Autónoma desde terminal (CLI):**
  1. Clona `https://github.com/MauricioPerera/mcp-sqlite-airtable.git` e instala dependencias con `npm install`.
  2. Lanza `npm run cf:setup` (asistente web local en `127.0.0.1:3456`) o despliega con `cf auth login` / `wrangler deploy` cargando el secreto `MCP_API_TOKEN` (sin guardar tokens en el repo).
  3. Ejecuta la prueba completa de extremo a extremo contra un workspace aislado:
     ```bash
     npm run cf:e2e -- --url https://<mi-worker>.workers.dev
     ```
     (con `MCP_API_TOKEN` en variable de entorno temporal) y confírmame que los **11/11 pasos** pasan.

---

### Fase 2 — Conexión MCP y diseño del esquema de datos

1. Elige un `<workspace>` claro según mi caso de uso (por ejemplo `crm`, `cms`, `ops`, `erp`).
2. Ayúdame a conectar mi cliente MCP al endpoint Streamable HTTP:
   - URL: `https://<mi-worker>.workers.dev/w/<workspace>/mcp`
   - Cabecera: `Authorization: Bearer <MCP_API_TOKEN>`
3. Verifica la conexión llamando a **`auth_whoami`** (`isRootAdmin: true`).
4. Diseña conmigo el modelo de datos:
   - Si encaja con `crm`, `kanban` o `inventory`, sugiere arrancar rápido con **`at_apply_template`**.
   - Si necesito tablas a medida, créalas con **`at_create_base`**, **`at_create_table`** y **`at_add_field`** (aprovechando `link`, `lookup`, `rollup` y `formula`), además de vistas (`at_create_view`) y automatizaciones (`at_create_automation`).

---

### Fase 3 — Multi-agente y permisos mínimos (`auth_*`)

Aplica el **principio de mínimo privilegio**: no compartas el `MCP_API_TOKEN` raíz con agentes secundarios ni frontends. Crea credenciales independientes con **`auth_create_user`** según lo que necesite:

1. **Agente lector (ej. análisis, soporte o RAG) solo en tablas concretas:**
   ```json
   {
     "name": "agente-lector",
     "role": "read_only",
     "description": "Solo lectura sobre deals y orders",
     "permissions": {
       "allowedTables": ["crm.deals", "orders"]
     }
   }
   ```
2. **Agente editor acotado por reglas de tabla (`custom`):**
   ```json
   {
     "name": "agente-ventas",
     "role": "custom",
     "permissions": {
       "actions": ["read"],
       "allowedBases": ["crm"],
       "tableRules": [
         { "table": "crm.deals", "actions": ["read", "create", "update"] },
         { "table": "crm.clients", "actions": ["read"] }
       ],
       "allowRawSql": false
     }
   }
   ```
3. **Token dedicado de solo lectura para mi web headless (`web-publica`):**
   ```json
   {
     "name": "web-headless",
     "role": "read_only",
     "permissions": {
       "allowedTables": ["cms.posts", "cms.categories"]
     }
   }
   ```
Guarda cada `token` (`mcp_u_...`) entregado al momento porque solo se almacena su hash SHA-256 (si se pierde, usa `auth_rotate_user_token`).

---

### Fase 4 — Conectar mi web headless / frontend (`/api/v1/*`)

Cuando quiera consumir los datos desde una web (Next.js, Astro, Remix, Vite, Workers, móvil, etc.):

1. Revisa el contrato vivo en:
   `GET https://<mi-worker>.workers.dev/w/<workspace>/api/v1/openapi.json`
2. Genera el cliente o ejemplos de fetch usando filtros, ordenamiento y expansión de relaciones:
   ```bash
   curl -H "Authorization: Bearer mcp_u_..." \
     "https://<mi-worker>.workers.dev/w/<workspace>/api/v1/bases/<baseId>/tables/<tabla>/records?filter=published:eq:true&sort=-created_at&expandLinks=true&limit=20"
   ```
3. Si necesito actualizaciones en tiempo real, conecta un consumidor SSE a:
   `GET /w/<workspace>/api/v1/events/stream?table=*` (filtra automáticamente según los permisos del token).
4. **Seguridad web:**
   - Recomienda mantener el Bearer token en un **BFF / API route del servidor** cuando la app tenga datos privados o permisos de escritura.
   - Si una SPA pública consulta directamente al Worker con un token `read_only` acotado, recuérdame configurar el secreto/variable `ALLOWED_ORIGINS` con el dominio exacto de mi web (`https://mi-sitio.com`) para habilitar CORS de forma segura.

---

## Lo que quiero construir

> *(Rellena estas 4 líneas antes de enviárselo a tu IA)*

- **Objetivo:** [Describe qué quieres gestionar o automatizar: ej. CRM para clientes, CMS de mi blog, inventario, tablero operativo...]
- **Quién se conecta:** [Describe tus agentes o equipo: ej. 1 agente admin + 1 agente de soporte solo lectura + automatizaciones...]
- **Web o app que leerá los datos:** [Ej. Next.js / Astro / app interna que mostrará catálogo y escuchará cambios en vivo, o "por ahora solo MCP"]
- **Preferencia de despliegue:** [Ej. "Guíame con el botón de 1 clic en Cloudflare" / "Despliégalo tú por CLI" / "Primero en local con Node.js"]
