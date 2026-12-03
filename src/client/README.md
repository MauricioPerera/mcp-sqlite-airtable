# `src/client/` — Cliente CLI de Logs en Tiempo Real (Cero Polling)

Cliente de consumo continuo para bitácoras SQLite basado al 100% en canales *push* MCP (`events/stream` o `subscriptions/listen`).

## Archivos (`3`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `eventLogClient.ts` | `EventLogClient`, `parseFilterArg`, `EventClientMode` (`'stream' \| 'listen'`). Mantiene búfer SSE acotado (`maxBufferBytes`), reconexión exponencial por `cursor`, envío de Bearer token y `X-Workspace-Id`, y drenaje mediante `events_poll(ack: true)` al recibir notificaciones en modo `listen`. |
| `logWriter.ts` | `EventLogWriter`, `formatEventLog`, `LogFormat` (`'pretty' \| 'jsonl'`). Escribe eventos formateados a `stdout` y/o archivo en modo `append` creando directorios padre automáticamente. |
| `cli.ts` | `ClientCliConfig`, `parseClientCliArgs`: binario `mcp-sqlite-log-client` con ejecución CLI, manejo de señales `SIGINT`/`SIGTERM` y carga de flags/entorno (`MCP_URL`, `MCP_API_TOKEN`, `MCP_WORKSPACE_ID`). |
