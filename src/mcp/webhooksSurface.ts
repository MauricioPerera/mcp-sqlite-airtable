import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { WebhookManager } from '../events/webhookManager.js';
import { assertPermission, canPerform, type AuthPrincipal } from '../auth/authTypes.js';
import { CrudOperationSchema, FilterConditionSchema } from '../types.js';
import { webhooksHtml } from './webhooksWidget.js';

export const WEBHOOKS_UI_URI = 'ui://agentbase/webhooks-v5.html';
export function attachWebhooksSurface(mcp: McpServer, store: SqliteStoreCore, manager: WebhookManager, principal: () => AuthPrincipal, origin?: string) {
  const db = store.getDriver();
  const revision = (id: string) => createHash('sha256').update(JSON.stringify(db.get('SELECT * FROM _mcp_webhooks WHERE id=?', id))).digest('hex');
  const output = (data: Record<string, unknown>, meta?: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data, ...(meta ? { _meta: meta } : {}) });
  const hooks = () => manager.list(principal(), origin).map(h => {
    const sub = h.direction === 'outgoing' ? store.getSubscription(String(h.id)) : null;
    return { ...h, revision: revision(String(h.id)), ...(sub ? { operations: sub.operations, filters: sub.filters } : {}) };
  });
  const fresh = (id: string, expected: string) => {
    const h = hooks().find(h => h.id === id);
    if (!h) throw new Error('La conexión ya no está disponible o no tienes permiso.');
    if (h.revision !== expected) throw new Error('La conexión cambió. Actualiza antes de guardar; tu borrador se conserva.');
    return h;
  };
  const read = () => {
    assertPermission(principal(), 'admin');
    const targetTables = store.listTables().filter(t => !t.name.startsWith('_mcp_') && canPerform(principal(), 'admin', { physicalTable: t.name }) && canPerform(principal(), 'read', { physicalTable: t.name })).map(t => ({ name: t.name, columns: store.describeTable(t.name).columns.map(c => ({ name: c.name, type: c.type })), canReceive: t.name !== 'agentbase_alerts' && canPerform(principal(), 'create', { physicalTable: t.name }), canSend: canPerform(principal(), 'events', { physicalTable: t.name }) }));
    return { mode: 'webhooks', webhooks: hooks(), targetTables, realtimeOrigin: origin ?? null, canCreateInbox: canPerform(principal(), 'schema', { baseId: 'integrations' }) && canPerform(principal(), 'admin', { baseId: 'integrations' }) };
  };
  const id = z.string().min(1).max(100), expectedRevision = z.string().length(64);
  const name = z.string().trim().min(1).max(120), secret = z.string().min(16).max(512);
  const eventTypes = z.array(z.string().min(1).max(256)).max(100);
  const annotations = { readOnlyHint: false, destructiveHint: false };
  const appOnly = { ui: { visibility: ['app'] } };
  for (const [tool, title, entrypoints] of [
    ['agentbase_webhooks_panel', 'Webhooks de AgentBase', [{ type: 'thread' }]],
    ['agentbase_show_webhooks', 'Mostrar administración de webhooks', []],
  ] as const) mcp.registerTool(tool, { title, description: 'Abre la UI de webhooks: crear receptores y emisores, activar/pausar, configurar firmas, papelera, recibos, entregas e intentos y reintentar fallidas. Abrirla no modifica datos. Admin requerido.', inputSchema: z.object({}), annotations: { readOnlyHint: true, destructiveHint: false }, _meta: { ui: { resourceUri: WEBHOOKS_UI_URI }, 'openai/ui': { entrypoints } } }, async () => output(read()));
  for (const resourceUri of [WEBHOOKS_UI_URI, 'ui://agentbase/webhooks-v4.html', 'ui://agentbase/webhooks-v3.html', 'ui://agentbase/webhooks-v2.html', 'ui://agentbase/webhooks-v1.html']) mcp.registerResource(resourceUri === WEBHOOKS_UI_URI ? 'agentbase-webhooks' : `agentbase-webhooks-${/v\d+/.exec(resourceUri)?.[0]}`, resourceUri, { title: 'Administración de webhooks', mimeType: 'text/html;profile=mcp-app' }, async () => {
    assertPermission(principal(), 'admin');
    return { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: webhooksHtml, _meta: { ui: { csp: { connectDomains: origin ? [origin] : [], resourceDomains: [] } }, 'openai/widgetCSP': { connect_domains: origin ? [origin] : [], resource_domains: [] }, 'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['fullscreen', 'inline'] } } }] };
  });
  mcp.registerTool('agentbase_webhooks_list', { title: 'Actualizar conexiones de webhooks', inputSchema: z.object({}), annotations: { readOnlyHint: true }, _meta: appOnly }, async () => output(read()));
  mcp.registerTool('agentbase_webhooks_receipt_data', { title: 'Ver datos de un evento recibido', inputSchema: z.object({ id, eventId: z.string().min(1).max(256) }), annotations: { readOnlyHint: true }, _meta: appOnly }, async ({ id, eventId }) => {
    const hook = db.get<{ direction: string; table_name: string; config_json: string }>('SELECT direction,table_name,config_json FROM _mcp_webhooks WHERE id=?', id);
    if (!hook) throw new Error('El webhook ya no está disponible.');
    assertPermission(principal(), 'admin', { physicalTable: hook.table_name });
    assertPermission(principal(), 'read', { physicalTable: hook.table_name });
    if (hook.direction !== 'incoming') throw new Error('Solo los receptores tienen eventos recibidos.');
    const receipt = db.get<{ event_id: string; event_type: string; received_at: string; status: string; row_id: string | null }>('SELECT event_id,event_type,received_at,status,row_id FROM _mcp_webhook_receipts WHERE endpoint_id=? AND event_id=?', id, eventId);
    if (!receipt) throw new Error('Ese evento no pertenece a este receptor.');
    const record = receipt.row_id === null ? null : store.getRecord(hook.table_name, receipt.row_id);
    const payloadColumn = JSON.parse(hook.config_json).payloadColumn;
    let payload: unknown = record?.[payloadColumn] ?? null;
    if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { /* Preserve non-JSON values if the stored record was edited. */ } }
    // Data belongs to the UI only; opening a record does not inject its body into model context.
    return output({ eventId, recordAvailable: record !== null }, { receiptData: { receipt, table: hook.table_name, record, payloadColumn, payload } });
  });
  mcp.registerTool('agentbase_webhooks_create', { title: 'Crear conexión desde la UI', inputSchema: z.discriminatedUnion('direction', [
    z.object({ direction: z.literal('incoming'), name, provider: z.enum(['stripe', 'standard', 'hmac']), table: z.string().min(1).max(160).optional(), payloadColumn: z.string().min(1).max(100).optional(), mapping: z.record(z.string().min(1).max(100), z.string().max(500)).optional(), eventTypes: eventTypes.optional(), secret: secret.optional(), enabled: z.boolean() }),
    z.object({ direction: z.literal('outgoing'), name, table: z.string().min(1).max(160), url: z.url(), operations: z.array(CrudOperationSchema).min(1), filters: z.array(FilterConditionSchema).max(100).optional(), secret: secret.optional(), enabled: z.boolean() }),
  ]), annotations, _meta: appOnly }, async input => {
    const result = input.direction === 'incoming' ? manager.createIncoming(principal(), input, origin) : manager.createOutgoing(principal(), input, origin);
    const { signingSecret, ...safe } = result;
    return output({ ...safe, revision: revision(String(result.webhook.id)) }, signingSecret ? { issuedSecret: signingSecret } : undefined);
  });
  mcp.registerTool('agentbase_webhooks_save', { title: 'Guardar configuración de conexión', inputSchema: z.object({ id, expectedRevision, name, enabled: z.boolean(), secret: secret.optional(), eventTypes: eventTypes.optional() }), annotations, _meta: appOnly }, async ({ id, expectedRevision, name, ...change }) => {
    fresh(id, expectedRevision);
    const result = store.withTransaction(() => {
      const result = manager.configure(principal(), id, change, origin);
      db.run('UPDATE _mcp_webhooks SET name=? WHERE id=?', name, id);
      db.run('UPDATE _mcp_subscriptions SET name=? WHERE id=?', name, id);
      return result;
    });
    return output({ saved: true, webhook: { ...result.webhook, name, revision: revision(id) } });
  });
  mcp.registerTool('agentbase_webhooks_action', { title: 'Administrar conexión de webhooks', inputSchema: z.object({ id, expectedRevision, action: z.enum(['pause', 'resume', 'trash', 'test']) }), annotations, _meta: appOnly }, async ({ id, expectedRevision, action }) => {
    fresh(id, expectedRevision);
    if (action === 'trash') return output(manager.remove(principal(), id));
    if (action === 'test') return output(await manager.testOutgoing(principal(), id));
    return output(manager.configure(principal(), id, { enabled: action === 'resume' }, origin));
  });
  mcp.registerTool('agentbase_webhooks_retry', { title: 'Reintentar una entrega fallida desde la UI', inputSchema: z.object({ id, expectedAttempts: z.number().int().min(0) }), annotations, _meta: appOnly }, async ({ id, expectedAttempts }) => {
    const current = manager.delivery(principal(), id).delivery;
    if (current.state !== 'failed' || current.attempts !== expectedAttempts) throw new Error('La entrega cambió o ya no está fallida. Actualiza su historial antes de reintentar.');
    return output(manager.delivery(principal(), id, true));
  });
}
