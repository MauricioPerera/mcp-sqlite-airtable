import { attachWebhooksSurface } from './webhooksSurface.js';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { EventHub } from '../events/eventHub.js';
import type { AuthStore } from '../auth/authStore.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import type { AuthPrincipal } from '../auth/authTypes.js';
import { CrudOperationSchema, FilterConditionSchema } from '../types.js';
import { getWebhookManager } from '../events/webhookManager.js';

export function attachWebhookTools(mcp: McpServer, store: SqliteStoreCore, hub: EventHub, principal: () => AuthPrincipal, airtable?: AirtableEngine, auth?: AuthStore, origin?: string) {
  const manager = getWebhookManager(store, hub, airtable, auth);
  attachWebhooksSurface(mcp, store, manager, principal, origin);
  const result = (output: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output });
  const id = z.string().min(1).max(100);
  const eventTypes = z.array(z.string().min(1).max(256)).max(100);
  const secret = z.string().min(16).max(512).describe('Secreto de firma del endpoint, nunca el token MCP ni una API key de Stripe.');
  const annotations = { readOnlyHint: false, destructiveHint: false };
  mcp.registerTool('webhooks_create_incoming', {
    title: 'Recibir webhooks en una tabla',
    description: 'Crea un endpoint HTTPS para recibir POST de Stripe, Standard Webhooks o HMAC genérico. Verifica firma y timestamp, deduplica por id y conserva el JSON completo. Sin table crea una tabla visible en la base integrations. Stripe puede crearse sin secret (pausado) para obtener la URL, registrarla en Stripe y configurar después su whsec_. Admin requerido. Límite 2 MiB/evento.',
    inputSchema: z.object({ name: z.string().min(1).max(120), provider: z.enum(['stripe', 'standard', 'hmac']), table: z.string().min(1).max(160).optional().describe('Nombre físico SQLite de una tabla existente; omitir para crear una bandeja nueva.'), payloadColumn: z.string().min(1).max(100).optional(), mapping: z.record(z.string().min(1).max(100), z.string().max(500)).optional().describe('Columna: JSON Pointer (/data/object/id) o $event_id, $event_type, $provider, $received_at. No ejecuta código.'), eventTypes: eventTypes.optional(), secret: secret.optional(), enabled: z.boolean().optional() }), annotations,
  }, async input => result(manager.createIncoming(principal(), input, origin)));
  mcp.registerTool('webhooks_create_outgoing', {
    title: 'Enviar eventos de una tabla por webhook',
    description: 'Crea un webhook HTTPS firmado con Standard Webhooks para eventos create/update/delete de una tabla SQLite física. Entrega inmediata por push, sin polling. Bloquea URLs privadas, redirecciones y bucles directos al mismo receptor. Admin requerido. El secreto generado se devuelve una sola vez.',
    inputSchema: z.object({ name: z.string().min(1).max(120), table: z.string().min(1).max(160), url: z.url(), secret: secret.optional(), operations: z.array(CrudOperationSchema).min(1).optional(), filters: z.array(FilterConditionSchema).max(100).optional(), enabled: z.boolean().optional() }), annotations,
  }, async input => result(manager.createOutgoing(principal(), input, origin)));
  mcp.registerTool('webhooks_list', { title: 'Listar conexiones webhook', description: 'Muestra conexiones entrantes y salientes, URL, estado y recuentos de recepción; oculta los secretos. Admin requerido.', inputSchema: z.object({}), annotations: { readOnlyHint: true } }, async () => result({ webhooks: manager.list(principal(), origin) }));
  mcp.registerTool('webhooks_configure', { title: 'Activar, pausar o configurar un webhook', description: 'Configura el secreto de Stripe u otro proveedor, activa/pausa o cambia tipos aceptados en un receptor. Cambiar secret sustituye la firma anterior. No devuelve secretos. Admin requerido.', inputSchema: z.object({ id, enabled: z.boolean().optional(), secret: secret.optional(), eventTypes: eventTypes.optional() }), annotations }, async ({ id, ...change }) => result(manager.configure(principal(), id, change, origin)));
  mcp.registerTool('webhooks_delete', { title: 'Mover un webhook a la papelera', description: 'Pausa la conexión y la mueve a la papelera. Conserva datos recibidos y deduplicación. trash_restore la recupera pausada; reactívala explícitamente. Admin requerido.', inputSchema: z.object({ id }), annotations }, async ({ id }) => result(manager.remove(principal(), id)));
  mcp.registerTool('webhooks_receipts', { title: 'Ver eventos recibidos por webhook', description: 'Lista los ids y registros creados por un receptor, con paginación. Los reintentos duplicados no crean filas adicionales. Admin requerido.', inputSchema: z.object({ id, limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).default(0) }), annotations: { readOnlyHint: true } }, async ({ id, limit, offset }) => result({ receipts: manager.receipts(principal(), id, limit, offset) }));
  mcp.registerTool('webhooks_test_outgoing', { title: 'Probar entrega de un webhook saliente', description: 'Envía un evento sintético firmado agentbase.webhook.test al destino configurado y verifica su respuesta HTTP. No simula que proviene de Stripe. Admin requerido.', inputSchema: z.object({ id }), annotations }, async ({ id }) => result(await manager.testOutgoing(principal(), id)));
  mcp.registerTool('webhooks_deliveries', { title: 'Consultar entregas salientes', description: 'Lista la cola durable: pendientes, reintentos, confirmadas, bloqueadas, fallidas o archivadas. Conserva el historial entre reinicios y oculta cuerpos y secretos. Admin requerido. No hace polling ni env�a solicitudes al destino.', inputSchema: z.object({ subscriptionId: id.optional(), state: z.enum(['pending','inflight','retry','delivered','blocked','failed','archived']).optional(), limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).default(0) }), annotations: { readOnlyHint: true } }, async ({ subscriptionId, state, limit, offset }) => result(manager.deliveries(principal(), subscriptionId, state, limit, offset)));
  mcp.registerTool('webhooks_delivery_status', { title: 'Ver intentos de una entrega', description: 'Muestra estado, intentos HTTP y resoluciones de una entrega persistente. No expone el payload ni secretos. Admin requerido.', inputSchema: z.object({ id }), annotations: { readOnlyHint: true } }, async ({ id }) => result(manager.delivery(principal(), id)));
  mcp.registerTool('webhooks_retry_delivery', { title: 'Reintentar una entrega pendiente o fallida', description: 'Reanuda una entrega conservando el mismo eventId y su historial. Requiere suscripci�n activa, mismos filtros y destino original; no repite confirmadas ni solicitudes en curso. Abre un nuevo presupuesto de 8 intentos. Admin requerido.', inputSchema: z.object({ id }), annotations }, async ({ id }) => result(manager.delivery(principal(), id, true)));

}
