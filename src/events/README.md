# `src/events/` — Filtros, Webhooks Anti-SSRF y `EventHub`

Pipeline reactivo 100% push encargado de evaluar suscripciones, despachar notificaciones en tiempo real hacia clientes MCP/SSE y enviar webhooks firmados.

## Archivos (`3`)

| Archivo | Rol y exportaciones clave |
|---|---|
| `filterEngine.ts` | `matchesFilterCondition`, `matchesAllFilters`, `matchesEventSubscription`, `toEventOccurrence`. Evalúa los 13 operadores de filtro (`eq`..`is_not_null`), `changedFields` en `update`, `matchTarget` (`after`/`before`/`any`) y TTL (`expiresAt`). |
| `webhookDispatcher.ts` | `validateWebhookUrl`, `signWebhookPayload`, `isStandardWebhookSecret`, `signStandardWebhook`, `verifyStandardWebhookCallback`, `dispatchSignedWebhook`, `deliverWebhook`, `BoundedWebhookQueue`. Bloquea `http:` (salvo `allowHttp`/`allowPrivate`), loopback, rangos privados IPv4/IPv6, link-local/metadata `169.254.169.254`, credenciales en URL y redirecciones 3xx (`redirect: 'manual'`). Para secretos `whsec_...` implementa **Standard Webhooks v1** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,...`, `x-mcp-subscription-id`) con verificación previa `{ type: 'verification', challenge }`; para otros secretos mantiene `HMAC-SHA256(secret, "${timestamp}.${body}")` en `x-mcp-signature`, acotando concurrencia (`maxConcurrency = 4`) y cola pendiente (`maxPending = 1,000`). |
| `eventHub.ts` | `EventHub`, `TooManyStreamListenersError`. Distribuye eventos hacia `InMemoryServerEventBus` (`2026-07-28`), `ServerNotifier` (`agents`), sesiones `stdio` suscritas, hasta `200` `streamListeners` SSE concurrentes y `webhookQueue`. |
