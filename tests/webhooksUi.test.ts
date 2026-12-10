import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { AuthStore } from '../src/auth/authStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import { getTrash } from '../src/db/trashStore.js';
import { ROOT_ADMIN_PRINCIPAL } from '../src/auth/authTypes.js';
import { WEBHOOKS_UI_URI } from '../src/mcp/webhooksSurface.js';
import { signStandardWebhook } from '../src/events/webhookDispatcher.js';

describe('webhooks MCP App UI', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
  async function setup() {
    const hub = new EventHub({ allowPrivateWebhooks: true });
    const store = new SqliteStore(':memory:', ev => hub.publishDbEvent(ev, store.listSubscriptions()));
    const auth = new AuthStore(store.getDriver());
    const http = await startHttpServer({ store, hub, authStore: auth, host: '127.0.0.1', port: 0, apiToken: 'root-ui-tests' });
    cleanup.push(() => store.close(), () => http.close());
    store.createTable('source', [{ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }, { name: 'marker', type: 'TEXT' }]);
    async function connect(token: string) { const c = new Client({ name: 'webhook-ui-test', version: '1' }, { versionNegotiation: { mode: 'auto' } }); await c.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })); cleanup.push(() => c.close()); return c; }
    const root = await connect('root-ui-tests');
    const call = async (name: string, args: Record<string, unknown> = {}) => { const r = await root.callTool({ name, arguments: args }); if (r.isError) throw new Error(JSON.stringify(r.content)); return r as any; };
    return { store, auth, connect, root, call, url: http.url };
  }
  it('publishes a thread panel and sidebar section while denying readers the UI and mutations', async () => {
    const f = await setup(); const tools = await f.root.listTools();
    const panel = tools.tools.find(t => t.name === 'agentbase_webhooks_panel')!;
    expect(panel._meta?.['openai/ui']).toMatchObject({ entrypoints: [{ type: 'thread' }] });
    const resource = await f.root.readResource({ uri: WEBHOOKS_UI_URI });
    expect(resource.contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect((resource.contents[0] as any).text).toContain('Nuevo entrante');
    const main = await f.root.readResource({ uri: 'ui://agentbase/table-v30.html' });
    expect((main.contents[0] as any).text).toContain('agentbase_webhooks_list');
    expect((await f.root.readResource({ uri: 'ui://agentbase/table-v29.html' })).contents).toHaveLength(1);
    const reader = await f.connect(f.auth.createUser({ name: 'reader', role: 'read_only' }).token);
    expect((await reader.callTool({ name: 'agentbase_webhooks_panel', arguments: {} })).isError).toBe(true);
    expect((await reader.callTool({ name: 'agentbase_webhooks_create', arguments: { direction: 'incoming', name: 'denied', provider: 'standard', enabled: false } })).isError).toBe(true);
    expect(f.store.getDriver().get<{ n: number }>('SELECT COUNT(*) n FROM _mcp_webhooks')!.n).toBe(0);
  });
  it('returns generated secrets only to the UI and protects stale edits and recoverable deletion', async () => {
    const f = await setup();
    const created = await f.call('agentbase_webhooks_create', { direction: 'incoming', name: 'Receiver', provider: 'standard', enabled: false });
    const secret = created._meta.issuedSecret; expect(secret).toMatch(/^whsec_/);
    expect(JSON.stringify(created.structuredContent) + JSON.stringify(created.content)).not.toContain(secret);
    const h = (await f.call('agentbase_webhooks_list')).structuredContent.webhooks[0];
    await f.call('agentbase_webhooks_save', { id: h.id, expectedRevision: h.revision, name: 'Renamed receiver', enabled: true, eventTypes: ['example.created'] });
    await expect(f.call('agentbase_webhooks_save', { id: h.id, expectedRevision: h.revision, name: 'stale', enabled: false })).rejects.toThrow('cambió');
    const current = (await f.call('agentbase_webhooks_list')).structuredContent.webhooks[0];
    expect(current.name).toBe('Renamed receiver'); expect(current.enabled).toBe(true);
    expect(JSON.stringify(current)).not.toContain(secret);
    await f.call('agentbase_webhooks_action', { id: current.id, expectedRevision: current.revision, action: 'trash' });
    const tombstone = getTrash(f.store.getDriver()).list(ROOT_ADMIN_PRINCIPAL).find(t => t.kind === 'webhook')!;
    expect(tombstone).toBeTruthy();
    await f.call('trash_restore', { id: tombstone.id });
    expect((await f.call('agentbase_webhooks_list')).structuredContent.webhooks[0].enabled).toBe(false);
    expect(f.store.getDriver().get<{ secret: string }>('SELECT secret FROM _mcp_webhooks WHERE id=?', current.id)?.secret).toBe(secret);
  });
  it('opens the exact stored event in UI metadata and enforces its receiver and table permissions', async () => {
    const f = await setup();
    const created = await f.call('agentbase_webhooks_create', { direction: 'incoming', name: 'Dummy receiver', provider: 'standard', enabled: true });
    const hook = created.structuredContent.webhook;
    const samples = [1, 2, 3].map(n => ({ id: `dummy-${n}`, type: 'demo.order.created', dummy: true, data: { orderId: `DEMO-00${n}`, amount: n * 100, customer: `Cliente ficticio ${n}` } }));
    for (const sample of samples) {
      const body = JSON.stringify(sample), timestamp = Math.floor(Date.now() / 1000);
      const response = await fetch(new URL(hook.path, f.url), { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': sample.id, 'webhook-timestamp': String(timestamp), 'webhook-signature': signStandardWebhook(created._meta.issuedSecret, sample.id, timestamp, body) }, body });
      expect(response.status).toBe(200);
    }
    expect((await f.call('webhooks_receipts', { id: hook.id })).structuredContent.receipts).toHaveLength(3);
    for (const sample of samples) {
      const detail = await f.call('agentbase_webhooks_receipt_data', { id: hook.id, eventId: sample.id });
      expect(detail._meta.receiptData.payload).toEqual(sample);
      expect(detail._meta.receiptData.record.event_id).toBe(sample.id);
      expect(JSON.stringify(detail.structuredContent) + JSON.stringify(detail.content)).not.toContain(sample.data.customer);
    }
    const other = await f.call('agentbase_webhooks_create', { direction: 'incoming', name: 'Other receiver', provider: 'standard', enabled: false });
    await expect(f.call('agentbase_webhooks_receipt_data', { id: other.structuredContent.webhook.id, eventId: samples[0].id })).rejects.toThrow('no pertenece');
    const restricted = await f.connect(f.auth.createUser({ name: 'cannot-read-payload', role: 'custom', permissions: { actions: ['admin', 'read'], tableRules: [{ table: hook.table_name, actions: ['admin'] }] } }).token);
    expect((await restricted.callTool({ name: 'agentbase_webhooks_receipt_data', arguments: { id: hook.id, eventId: samples[0].id } })).isError).toBe(true);
    const reader = await f.connect(f.auth.createUser({ name: 'Reader', role: 'read_only' }).token);
    expect((await reader.callTool({ name: 'agentbase_webhooks_receipt_data', arguments: { id: hook.id, eventId: samples[0].id } })).isError).toBe(true);
    f.store.getDriver().run(`DELETE FROM "${hook.table_name}" WHERE event_id=?`, samples[0].id);
    const deleted = await f.call('agentbase_webhooks_receipt_data', { id: hook.id, eventId: samples[0].id });
    expect(deleted.structuredContent.recordAvailable).toBe(false);
    expect(deleted._meta.receiptData.record).toBeNull();
    expect(deleted._meta.receiptData.payload).toBeNull();
  });
  it.each(['demo.order.created', 'demo.ignored'])('pushes a signed receipt to the authenticated UI stream: %s', async type => {
    const f = await setup();
    const made = await f.call('agentbase_webhooks_create', { direction: 'incoming', name: 'Live receiver', provider: 'standard', eventTypes: ['demo.order.created'], enabled: true });
    const hook = made.structuredContent.webhook;
    const connection = await f.call('agentbase_navigation_connect');
    expect(JSON.stringify(connection.structuredContent) + JSON.stringify(connection.content)).not.toContain('ticket=');
    const ticket = new URL(connection._meta.navigationStream.url);
    const abort = new AbortController(); cleanup.push(() => abort.abort());
    const origin = 'https://ui.web-sandbox.oaiusercontent.com';
    const response = await fetch(new URL(ticket.pathname + ticket.search, f.url), { headers: { origin }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
    expect(response.status).toBe(200); expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body!.getReader(), decoder = new TextDecoder(); let buffer = '';
    async function next(eventName: string): Promise<any> {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (frame.includes(`event: ${eventName}\n`)) return JSON.parse(frame.split('\ndata: ')[1]);
        } else {
          const chunk = await reader.read(); if (chunk.done) throw new Error('SSE closed before the event'); buffer += decoder.decode(chunk.value, { stream: true });
        }
      }
    }
    await next('data_ready');
    const sample = { id: 'push-dummy', type, dummy: true, data: { marker: 'LIVE-DUMMY', amount: 12500 } }, body = JSON.stringify(sample), timestamp = Math.floor(Date.now() / 1000);
    const posted = await fetch(new URL(hook.path, f.url), { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': sample.id, 'webhook-timestamp': String(timestamp), 'webhook-signature': signStandardWebhook(made._meta.issuedSecret, sample.id, timestamp, body) }, body });
    expect(posted.status).toBe(200);
    expect(await next('data_changed')).toEqual({ table: hook.table_name });
    const receipts = (await f.call('webhooks_receipts', { id: hook.id })).structuredContent.receipts;
    expect(receipts).toHaveLength(1); expect(receipts[0].event_id).toBe(sample.id);
    expect(receipts[0].status).toBe(type === 'demo.ignored' ? 'ignored' : 'stored');
    const replay = await fetch(new URL(ticket.pathname + ticket.search, f.url)); expect(replay.status).toBe(401);
    abort.abort();
  });
  it('creates a failed signed HTTP delivery, exposes its attempts and retries it once after recovery', async () => {
    let healthy = false, requests = 0;
    const receiver = createServer(async (req, res) => { for await (const _ of req) { /* consume raw body */ } requests++; res.writeHead(healthy ? 200 : 401); res.end(); });
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { receiver.closeAllConnections(); receiver.close(() => resolve()); }));
    const f = await setup();
    const made = await f.call('agentbase_webhooks_create', { direction: 'outgoing', name: 'Sender', table: 'source', url: `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`, operations: ['create'], enabled: true });
    const h = (await f.call('agentbase_webhooks_list')).structuredContent.webhooks[0];
    expect(h.operations).toEqual(['create']); expect(JSON.stringify(h)).not.toContain(made._meta.issuedSecret);
    const tested = (await f.call('agentbase_webhooks_action', { id: h.id, expectedRevision: h.revision, action: 'test' })).structuredContent;
    expect(tested.delivered).toBe(false); expect(tested.deliveryId).toBeTruthy();
    const failed = (await f.call('webhooks_delivery_status', { id: tested.deliveryId })).structuredContent;
    expect(failed.delivery.state).toBe('failed'); expect(failed.attempts[0].http_status).toBe(401);
    healthy = true;
    await f.call('agentbase_webhooks_retry', { id: tested.deliveryId, expectedAttempts: 1 });
    await vi.waitFor(async () => expect((await f.call('webhooks_delivery_status', { id: tested.deliveryId })).structuredContent.delivery.state).toBe('delivered'));
    const recovered = (await f.call('webhooks_delivery_status', { id: tested.deliveryId })).structuredContent;
    expect(recovered.attempts.map((a: any) => a.http_status)).toEqual([401, 200]);
    expect(recovered.delivery.event_id).toBe(failed.delivery.event_id);
    await expect(f.call('agentbase_webhooks_retry', { id: tested.deliveryId, expectedAttempts: 1 })).rejects.toThrow('ya no está fallida');
    expect(requests).toBe(2);
  });
});
