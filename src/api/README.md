# `src/api/` — API REST Headless, OpenAPI 3.1 y Stream SSE

Capa HTTP RESTful sobre `/api/v1/*` (y `/w/<workspaceId>/api/v1/*` en Cloudflare Workers) diseñada para frontends *headless*, scripts y BFFs bajo exactamente las mismas reglas RBAC que el servidor MCP.

## Archivos (`2`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `restApi.ts` | `MAX_API_BODY_BYTES` (`1 MB`), `MAX_IMPORT_API_BODY_BYTES` (`5 MB`), `RestApiDeps`, `parseFilterParam`, `parseApiFilters`, `parseApiSorts`, `parsePagination`, `handleRestApiRequest`. Expone especificación OpenAPI 3.1 dinámica (respetando `x-api-base-path`), streaming JSON con límite de bytes (`413`), exportación/importación de snapshots de base (`BaseSnapshot v1.0`), protección RBAC en `expandLinks`, búsqueda pre-filtrada, `/api/v1/events` sin fuga de cursor y `/api/v1/events/stream` con *replay* y evento `truncated`. |

## Rutas expuestas

- **Sistema e identidad:** `GET /api/v1/me`, `GET /api/v1/openapi.json`
- **Bases, snapshots y búsqueda Airtable:** `GET /api/v1/bases`, `GET /api/v1/bases/:baseId`, `GET /api/v1/bases/:baseId/export`, `POST /api/v1/bases/:baseId/import`, `GET /api/v1/bases/:baseId/search?q=...`
- **Registros y productividad:** `GET|POST /api/v1/bases/:baseId/tables/:table/records`, `GET|PATCH|PUT|DELETE /api/v1/bases/:baseId/tables/:table/records/:id`, `POST /api/v1/bases/:baseId/tables/:table/upsert`, `GET /api/v1/bases/:baseId/tables/:table/export?format=json|csv`, `GET|POST /api/v1/bases/:baseId/tables/:table/records/:id/comments`
- **Vistas:** `GET /api/v1/views`, `GET /api/v1/views/:viewId/records`
- **Tablas SQLite físicas:** `GET /api/v1/tables`, `GET /api/v1/tables/:table`, `GET|POST /api/v1/tables/:table/records`, `GET|PATCH|PUT|DELETE /api/v1/tables/:table/records/:id`
- **Eventos:** `GET /api/v1/events`, `GET /api/v1/events/stream`

## Archivos adicionales

- [publications.ts](publications.ts)
- [restApi.ts](restApi.ts)
