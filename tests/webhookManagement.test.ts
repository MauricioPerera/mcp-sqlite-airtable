import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { AuthStore } from '../src/auth/authStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { getWebhookManager, MAX_WEBHOOK_BYTES } from '../src/events/webhookManager.js';
import { ROOT_ADMIN_PRINCIPAL as root, buildPermissionsFromRole } from '../src/auth/authTypes.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import { getTrash } from '../src/db/trashStore.js';
import { deliverWebhook } from '../src/events/webhookDispatcher.js';

describe('Webhook management and authenticated public ingress', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
  async function fixture(path = ':memory:') {
    const hub = new EventHub();
    const store = new SqliteStore(path, event => hub.publishDbEvent(event, store.listSubscriptions()));
    const auth = new AuthStore(store.getDriver());
    const http = await startHttpServer({ store, hub, authStore: auth, host: '127.0.0.1', port: 0, apiToken: 'root-webhook-test' });
    const manager = getWebhookManager(store, hub);
    const client = new Client({ name: 'webhook-qa', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl), { requestInit: { headers: { Authorization: 'Bearer root-webhook-test' } } }));
    let closed = false;
    const close = async () => { if (closed) return; closed = true; await client.close(); await http.close(); store.close(); };
    cleanup.push(close);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return result.structuredContent as any;
    };
    return { hub, store, manager, http, client, call, close };
  }
  const stripeSecret = 'whsec_stripe_test_only_do_not_use';
  function stripe(body: string, timestamp = Math.floor(Date.now() / 1000)) { return { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=bad,v1=${createHmac('sha256', stripeSecret).update(`${timestamp}.${body}`).digest('hex')}` }; }
  const event = (id = 'evt_qa') => JSON.stringify({ id, type: 'checkout.session.completed', data: { object: { id: 'cs_qa', amount_total: 12345, currency: 'mxn', paid: false, zero: 0, label: 'México 🌮' } } });

  it('creates the URL first, then imports signed Stripe JSON and projects selected fields, exactly once concurrently', async () => {
    const f = await fixture();
    const created = await f.call('webhooks_create_incoming', { name: 'Stripe QA', provider: 'stripe' });
    const h = created.webhook;
    expect(h.enabled).toBe(false); expect(h.endpointUrl).toContain(h.path); expect(created.signingSecret).toBeUndefined();
    const body = event();
    expect((await fetch(f.http.url + h.path, { method: 'POST', headers: stripe(body), body })).status).toBe(503);
    await f.call('webhooks_configure', { id: h.id, secret: stripeSecret, enabled: true });
    const responses = await Promise.all(Array.from({ length: 8 }, () => fetch(f.http.url + h.path, { method: 'POST', headers: stripe(body), body }).then(r => r.json())));
    expect(responses.filter((x: any) => !x.duplicate)).toHaveLength(1);
    const rows = f.store.readRecords(h.table_name).rows;
    expect(rows).toHaveLength(1); expect(JSON.parse(rows[0].payload as string)).toEqual(JSON.parse(body));
    expect(rows[0].event_id).toBe('evt_qa');
    const listed = await f.call('webhooks_list');
    expect(JSON.stringify(listed)).not.toContain(stripeSecret);
    expect((await f.call('webhooks_receipts', { id: h.id })).receipts).toHaveLength(1);
  });

  it('rejects tampering, replay timestamps, missing signature, bad JSON, oversized bodies and wrong methods without changing records', async () => {
    const f = await fixture(); const { webhook: h } = await f.call('webhooks_create_incoming', { name: 'Stripe', provider: 'stripe', secret: stripeSecret });
    const body = event(); const url = f.http.url + h.path;
    for (const [raw, headers, code] of [
      [body + ' ', stripe(body), 401], [body, stripe(body, Math.floor(Date.now() / 1000) - 301), 401],
      [body, stripe(body, Math.floor(Date.now() / 1000) + 301), 401], [body, { 'content-type': 'application/json' }, 401],
      ['{bad', stripe('{bad'), 400], ['[]', stripe('[]'), 400],
    ] as const) expect((await fetch(url, { method: 'POST', headers, body: raw })).status).toBe(code);
    expect((await fetch(url)).status).toBe(405);
    const large = JSON.stringify({ id: 'big', payload: 'x'.repeat(MAX_WEBHOOK_BYTES) });
    expect((await fetch(url, { method: 'POST', headers: stripe(large), body: large })).status).toBe(413);
    expect((await fetch(f.http.url + '/api/v1')).status).toBe(401);
    expect(f.store.readRecords(h.table_name).rows).toHaveLength(0);
  });

  it('detects id collisions, filters event types and rolls back receipt+row together on schema failure', async () => {
    const f = await fixture();
    f.store.createTable('custom_inbox', [{ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }, { name: 'payload', type: 'TEXT' }, { name: 'session', type: 'TEXT', notNull: true }]);
    const { webhook: h } = await f.call('webhooks_create_incoming', { name: 'mapped', provider: 'stripe', secret: stripeSecret, table: 'custom_inbox', mapping: { session: '/data/object/id' }, eventTypes: ['checkout.session.completed'] });
    const send = (body: string) => fetch(f.http.url + h.path, { method: 'POST', body, headers: stripe(body) });
    expect((await send(event())).status).toBe(200);
    expect(f.store.readRecords('custom_inbox').rows[0].session).toBe('cs_qa');
    expect((await send(event().replace('12345', '999'))).status).toBe(409);
    const missing = JSON.stringify({ id: 'retry_after_fix', type: 'checkout.session.completed' });
    expect((await send(missing)).status).toBe(422);
    expect(f.manager.receipts(root, h.id, 100, 0)).toHaveLength(1);
    expect((await send(event('retry_after_fix'))).status).toBe(200);
    const ignored = JSON.stringify({ id: 'ignore', type: 'customer.created' });
    expect(await (await send(ignored)).json()).toMatchObject({ status: 'ignored' });
    expect(f.store.readRecords('custom_inbox').rows).toHaveLength(2);
  });

  it('uses persistent deduplication across a service restart and preserves rows through pause/delete/trash restore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentbase-hooks-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'db.sqlite'); let f = await fixture(path);
    const { webhook: h } = await f.call('webhooks_create_incoming', { name: 'durable', provider: 'stripe', secret: stripeSecret });
    const body = event('durable'); expect((await fetch(f.http.url + h.path, { method: 'POST', body, headers: stripe(body) })).status).toBe(200);
    await f.close(); f = await fixture(path);
    expect(await (await fetch(f.http.url + h.path, { method: 'POST', body, headers: stripe(body) })).json()).toMatchObject({ duplicate: true });
    await f.call('webhooks_delete', { id: h.id });
    const trash = getTrash(f.store.getDriver()).list(root).find(x => x.kind === 'webhook')!;
    expect(trash).toBeTruthy(); expect((await f.call('webhooks_list')).webhooks).toHaveLength(0);
    expect((await fetch(f.http.url + h.path, { method: 'POST', body, headers: stripe(body) })).status).toBe(404);
    await f.call('trash_restore', { id: trash.id });
    expect((await f.call('webhooks_list')).webhooks[0].enabled).toBe(false);
    await f.call('webhooks_configure', { id: h.id, enabled: true });
    expect(await (await fetch(f.http.url + h.path, { method: 'POST', body, headers: stripe(body) })).json()).toMatchObject({ duplicate: true });
    expect(f.store.readRecords(h.table_name).rows).toHaveLength(1);
  });

  it('accepts independently signed HMAC and Standard Webhooks, including the callback challenge', async () => {
    const f = await fixture();
    for (const provider of ['hmac', 'standard'] as const) {
      const made = await f.call('webhooks_create_incoming', { name: provider, provider }); const h = made.webhook;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({ type: 'example.created', data: { zero: 0, false: false, text: 'á' } }); const eventId = provider + '_event';
      const sign = (raw: string, id = eventId) => {
        const hmac = createHmac('sha256', provider === 'standard' ? Buffer.from(made.signingSecret.slice(6), 'base64') : made.signingSecret).update(`${id}.${timestamp}.${raw}`);
        return { 'content-type': 'application/json', ...(provider === 'standard' ? { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': 'v1,' + hmac.digest('base64') } : { 'x-webhook-id': id, 'x-webhook-timestamp': timestamp, 'x-webhook-signature': 'sha256=' + hmac.digest('hex') }) };
      };
      expect((await fetch(f.http.url + h.path, { method: 'POST', body, headers: sign(body) })).status).toBe(200);
      if (provider === 'standard') { const challenge = JSON.stringify({ challenge: 'random_nonce' }); expect(await (await fetch(f.http.url + h.path, { method: 'POST', body: challenge, headers: sign(challenge, 'challenge_id') })).json()).toEqual({ challenge: 'random_nonce' }); }
      expect(f.store.readRecords(h.table_name).rows).toHaveLength(1);
    }
  });

  it('denies management to readers and rejects deliveries when the owning admin is disabled', async () => {
    const f = await fixture();
    const reader = { id: 'reader', name: 'reader', role: 'read_only' as const, isRootAdmin: false, permissions: buildPermissionsFromRole('read_only') };
    expect(() => f.manager.createIncoming(reader, { name: 'denied', provider: 'hmac' })).toThrow();
    const { webhook: h } = f.manager.createIncoming(root, { name: 'disabled owner', provider: 'stripe', secret: stripeSecret });
    f.store.getDriver().run('UPDATE _mcp_webhooks SET owner_id=? WHERE id=?', 'deleted_user', h.id as string);
    expect((await fetch(f.http.url + h.path, { method: 'POST', body: event(), headers: stripe(event()) })).status).toBe(403);
  });

  it('manages outgoing signed subscriptions, guards pauses and private URLs, and recovers them paused from trash', async () => {
    const f = await fixture(); f.store.createTable('source', [{ name: 'id', type: 'INTEGER', primaryKey: true }]);
    await expect(f.call('webhooks_create_outgoing', { name: 'bad', table: 'source', url: 'https://127.0.0.1/test' })).rejects.toThrow();
    const made = await f.call('webhooks_create_outgoing', { name: 'out', table: 'source', url: 'https://example.com/hook', operations: ['create'], enabled: false }); const id = made.webhook.id;
    expect(made.signingSecret).toMatch(/^whsec_/); expect(f.store.listSubscriptions()).toHaveLength(0);
    await f.call('webhooks_configure', { id, enabled: true }); expect(f.store.listSubscriptions()).toHaveLength(1);
    await f.call('webhooks_delete', { id }); expect(f.store.getSubscription(id)).toBeNull();
    const trash = getTrash(f.store.getDriver()).list(root).find(x => x.kind === 'webhook')!;
    await f.call('trash_restore', { id: trash.id }); expect(f.store.getSubscription(id)).toBeTruthy(); expect(f.store.listSubscriptions()).toHaveLength(0);
    await f.call('webhooks_configure', { id, enabled: true }); expect(f.store.listSubscriptions()).toHaveLength(1);
  });

  it('receives the actual outbound dispatcher signature through HTTP without changing production SSRF policy', async () => {
    const f = await fixture(); const made = await f.call('webhooks_create_incoming', { name: 'end-to-end', provider: 'standard' });
    const sub = f.store.createSubscription({ table: 'source', webhookUrl: f.http.url + made.webhook.path, webhookSecret: made.signingSecret });
    const occurrence = { eventId: 'actual_dispatch', name: 'sqlite.record.created', timestamp: new Date().toISOString(), data: { table: 'source', operation: 'create' as const, rowId: '1', before: null, after: { zero: 0, false: false }, changedFields: ['zero', 'false'] }, cursor: '' };
    expect(await deliverWebhook(sub, occurrence, { allowPrivate: true, allowHttp: true })).toBe(true);
    expect(await deliverWebhook(sub, occurrence, { allowPrivate: true, allowHttp: true })).toBe(true);
    expect(f.store.readRecords(made.webhook.table_name).rows).toHaveLength(1);
  });
});
