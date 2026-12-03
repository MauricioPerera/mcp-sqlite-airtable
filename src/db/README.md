# `src/db/` — Drivers SQLite, Seguridad SQL y Núcleo Transaccional

Capa de persistencia SQLite desacoplada mediante la interfaz `SqlDriver` para soportar exactamente la misma lógica transaccional en **Node.js 24+** y **Cloudflare Durable Objects**.

## Archivos (`6`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `sqlDriver.ts` | Interfaz `SqlDriver` (`exec`, `run`, `get`, `all`, `transaction`, opcional `readOnlyAll`), `SqlParam` y `SqlRunResult`. |
| `nodeSqliteDriver.ts` | `NodeSqliteDriver`: usa `node:sqlite` (`DatabaseSync`), `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`, `BEGIN IMMEDIATE`/`SAVEPOINT` anidados y `PRAGMA query_only = ON` en `readOnlyAll`. |
| `durableObjectSqlDriver.ts` | `DurableObjectSqlDriver`: adapta `ctx.storage.sql` y `ctx.storage.transactionSync` del SDK de Cloudflare Workers / `agents`. |
| `sqlSafety.ts` | Tokenizer SQLite de una sola pasada sin AST externo (`validateIdentifier`, `quoteIdent`, `toSqlValue`, `buildSqlWhere`, `assertReadOnlySql`, `isPragmaTableListQuery`, `extractSqlReferencedTables`, `toPlainRow`). Bloquea CTEs mutantes, acceso a `_mcp_*`/`_cf_*`/`cf_agent*`/`sqlite_*`/`pragma_*`, esquemas ajenos a `main`/`temp`, sombreado CTE calificado (`main.tabla`) y bypasses por subconsultas, `TRIM/EXTRACT(... FROM ...)` o *comma-joins* tras `JOIN`/`INDEXED BY`/funciones de tabla. |
| `sqliteStoreCore.ts` | `SqliteStoreCore`: administra `_mcp_events` (con retención `maxEvents` por defecto `50,000`) y `_mcp_subscriptions`, transacciones con cola post-COMMIT (`pendingEvents`), límites `maxAffectedRows`, CRUD dinámico, `queryReadOnly` y `pollEvents` (con escaneo acotado a `10,000` filas y bandera `truncated`). |
| `sqliteStore.ts` | `SqliteStore`: subclase de conveniencia para Node.js que instancia `SqliteStoreCore` con `NodeSqliteDriver`. |

## Reglas de diseño críticas

1. **Eventos post-COMMIT:** ninguna mutación emite hacia `EventHub` hasta que cierra la transacción más externa (`txDepth === 0`). En rollback el buffer se descarta.
2. **Aislamiento de tablas reservadas:** `_mcp_*`, `_cf_*` y `sqlite_*` son invisibles en `listTables()`, bloqueadas por `validateIdentifier()` / `assertReadOnlySql()` y excluidas de consultas SQL directas de agentes.
