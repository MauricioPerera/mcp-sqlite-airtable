# `src/auth/` — Autenticación Multi-Agente y RBAC Granular

Modelo de identidad y autorización uniforme para MCP (`/mcp`), API REST (`/api/v1/*`) e interfaz HTMX (`/app/*`), persistido en `_mcp_users`.

## Archivos (`4`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `authTypes.ts` | Roles (`admin`, `read_write`, `read_only`, `custom`), `PERMISSION_ACTIONS` (`read`, `create`, `update`, `delete`, `schema`, `automations`, `events`, `sql`, `admin`), `ROOT_ADMIN_PRINCIPAL`, `buildPermissionsFromRole` (fail-closed ante listas explícitas vacías `[]`), `isGlobalAdminPrincipal`, `hasUnrestrictedTableScope`, `canPerform`, `assertPermission`, `canReadPhysicalTable`. |
| `authStore.ts` | `AuthStore`, `hashUserToken`, `generateUserToken` (`mcp_u_...`), `hashUserPassword`, `verifyUserPassword`, `verifyUserPasswordAsync`. Almacena únicamente hash SHA-256 de tokens y hash `pbkdf2_sha256$100000$<salt>$<hex>` de contraseñas. Incluye balanceo dummy PBKDF2 cuando falta usuario/contraseña, `authenticatePasswordAsync` no bloqueante y revocación inmediata de `_mcp_ui_sessions`, `_mcp_oauth_tokens` y `_mcp_oauth_codes` al rotar token, cambiar contraseña/rol/permisos, deshabilitar o eliminar un usuario. |
| `authContext.ts` | `runWithPrincipal`, `getActivePrincipal` sobre `AsyncLocalStorage<AuthPrincipal>` para propagar el principal activo de forma segura entre peticiones concurrentes. |
| `oauthServer.ts` | `OAuthStore`, `handleOAuthRequest`, `isOAuthEndpointPath`, `isAllowedOAuthRedirectUri`, `OAUTH_TOKEN_PREFIX` (`mcp_oa_`), `OAUTH_DEFAULT_SCOPE` (`mcp:full`). Servidor OAuth 2.1 integrado con PKCE `S256`, Dynamic Client Registration (RFC 7591), metadata RFC 9728 / RFC 8414, revocación y flujo de consentimiento HTML para clientes como ChatGPT/Dot y Claude, persistido en `_mcp_oauth_clients`, `_mcp_oauth_pending`, `_mcp_oauth_codes` y `_mcp_oauth_tokens`. |
