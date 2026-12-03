# `src/setup/` — Asistente Web Local de Despliegue Cloudflare

Interfaz web temporal en `http://127.0.0.1:3456` (`npm run cf:setup` / binario `setup`) para generar secretos y desplegar en Cloudflare Workers sin exponer credenciales en historial de shell.

## Archivos (`4`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `cloudflareOps.ts` | `SetupPayloadSchema` (valida token mínimo 16 chars y sin caracteres de control, nombre de Worker, ID de cuenta de 32 hex, `ALLOWED_ORIGINS`/`ALLOWED_HOSTNAMES`), `detectWorkerName`, `checkCloudflareStatus`, `writeLocalDevVars`, `pushSecretsToWorker` (vía `stdin`) y `buildAndDeployWithSecrets`. |
| `uiHtml.ts` | `renderSetupHtml`: genera la SPA local autocontenida con token generado en navegador, validación de cuenta y progreso de despliegue. |
| `setupServer.ts` | `startSetupServer`: servidor HTTP `127.0.0.1`-only con `hostHeaderValidation`, token CSRF generado por sesión, límite de cuerpo `32 KB` y endpoints `/api/status`, `/api/save-local`, `/api/push-secret`, `/api/deploy` y `/api/shutdown`. |
| `cli.ts` | `parseSetupCliArgs`, `runSetupCli`: arranca el asistente local y abre el navegador de forma no bloqueante salvo `--no-open`. |
