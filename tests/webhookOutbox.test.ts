import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { getWebhookManager } from '../src/events/webhookManager.js';
import { startWebhookOutbox, type OutboxOptions } from '../src/events/webhookOutbox.js';
import { WebhookHttpError } from '../src/events/webhookDispatcher.js';
import { ROOT_ADMIN_PRINCIPAL as root, buildPermissionsFromRole } from '../src/auth/authTypes.js';

describe('durable webhook outbox', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
  function database(path = ':memory:', options: OutboxOptions = {}, privateTargets = false) {
    const hub = new EventHub({ allowPrivateWebhooks: privateTargets });
    const store = new SqliteStore(path, event => hub.publishDbEvent(event, store.listSubscriptions()));
    const manager = getWebhookManager(store, hub);
    if (!store.getDriver().get("SELECT 1 FROM sqlite_master WHERE name='source'")) store.createTable('source', [{ name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true }, { name: 'value', type: 'TEXT' }]);
    const outbox = startWebhookOutbox(store, hub, options);
    let closed = false;
    const close = async () => { if (closed) return; closed = true; await outbox.close(); store.close(); };
    cleanup.push(close);
    return { store, hub, outbox, manager, close };
  }
  function directory() { const dir = mkdtempSync(join(tmpdir(), 'agentbase-outbox-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return join(dir, 'db.sqlite'); }
  const seed = (f: ReturnType<typeof database>, id = 'sub_outbox') => f.store.createSubscription({ id, table: 'source', operations: ['create'], webhookUrl: 'https://example.com/webhook', webhookSecret: 'whsec_' + Buffer.alloc(32, 5).toString('base64') });
  const state = (f: ReturnType<typeof database>) => f.outbox.list()[0];

  it('commits the row, event and delivery atomically and rolls all three back on outbox failure', async () => {
    const send = vi.fn(async () => true); const f = database(':memory:', { deliver: send }); seed(f);
    expect(() => f.store.withTransaction(() => { f.store.createRecord('source', { value: 'rolled back' }); expect(f.outbox.list()).toHaveLength(1); throw new Error('rollback'); })).toThrow('rollback');
    expect(f.store.readRecords('source').rows).toHaveLength(0); expect(f.outbox.list()).toHaveLength(0);
    f.store.getDriver().exec("CREATE TRIGGER reject_outbox BEFORE INSERT ON _mcp_webhook_outbox BEGIN SELECT RAISE(ABORT,'outbox disk failure'); END");
    expect(() => f.store.createRecord('source', { value: 'not accepted' })).toThrow('outbox disk failure');
    expect(f.store.readRecords('source').rows).toHaveLength(0); expect(f.store.getLatestSeq()).toBe(0);
    await new Promise(resolve => setImmediate(resolve)); expect(send).not.toHaveBeenCalled();
  });

  it('performs real HTTP retries for 503 and 429, honors Retry-After and preserves signed id/body', async () => {
    const requests: Array<{ id: string; body: string; time: number }> = []; const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
    const server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const id = String(req.headers['webhook-id']); const timestamp = String(req.headers['webhook-timestamp']);
      const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64');
      expect(req.headers['webhook-signature']).toBe('v1,' + signature);
      requests.push({ id, body, time: Date.now() });
      const status = [503, 429, 201][Math.min(requests.length - 1, 2)];
      res.writeHead(status, status === 429 ? { 'Retry-After': '1' } : {}); res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    const f = database(':memory:', { delaysMs: [10, 10, 10], random: () => 0.5 }, true);
    f.store.createSubscription({ table: 'source', operations: ['create'], webhookUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`, webhookSecret: secret });
    f.store.createRecord('source', { value: 'México 🌮 0 false' });
    await vi.waitFor(() => expect(state(f).state).toBe('delivered'), { timeout: 4000, interval: 20 });
    expect(requests).toHaveLength(3); expect(new Set(requests.map(r => r.id)).size).toBe(1); expect(new Set(requests.map(r => r.body)).size).toBe(1);
    expect(requests[2].time - requests[1].time).toBeGreaterThanOrEqual(950);
    expect(f.outbox.attempts(state(f).id).map(a => a.http_status)).toEqual([503, 429, 201]);
  });

  it('recovers a retry across close/reopen even when the original event log is pruned', async () => {
    const path = directory(); let now = Date.now(); const payloads: unknown[] = [];
    let f = database(path, { now: () => now, random: () => 0.5, delaysMs: [10000], deliver: async (_s, occurrence) => { payloads.push(occurrence); throw new WebhookHttpError(503); } }); seed(f);
    f.store.createRecord('source', { value: 'original intacto' }); await vi.waitFor(() => expect(state(f).state).toBe('retry'));
    const id = state(f).id; const eventId = state(f).event_id;
    f.store.createRecord('source', { value: 'another' }); await vi.waitFor(() => expect(f.outbox.list()).toHaveLength(2));
    f.store.pruneEvents(1); expect(f.store.getDriver().get('SELECT 1 FROM _mcp_events WHERE event_id=?', eventId)).toBeUndefined(); await f.close();
    now += 10001;
    const recovered: unknown[] = []; f = database(path, { now: () => now, deliver: async (_s, occurrence) => { recovered.push(occurrence); return true; } });
    await vi.waitFor(() => expect(f.outbox.publicJob(id).state).toBe('delivered'));
    expect(recovered).toContainEqual(payloads[0]); expect(f.outbox.publicJob(id).event_id).toBe(eventId); expect(f.outbox.publicJob(id).attempts).toBe(2);
    expect(f.store.readRecords('source').rows).toHaveLength(2);
  });

  it('recovers a delivery committed before dispatch and an abandoned inflight lease', async () => {
    const path = directory(); let now = Date.now(); const first = database(path, { now: () => now }); seed(first);
    first.store.createRecord('source', { value: 'committed before dispatch' }); const id = state(first).id;
    await first.close();
    const next = database(path, { now: () => now, deliver: async () => true });
    // Simulate an abrupt process death after claiming, before saving an acknowledgement.
    next.store.getDriver().run("UPDATE _mcp_webhook_outbox SET state='inflight',lease_token='dead-process',lease_until=?,attempts=1,cycle_attempts=1 WHERE id=?", now + 100, id);
    await next.close(); now += 101;
    const recovered = database(path, { now: () => now, deliver: async () => true });
    await vi.waitFor(() => expect(recovered.outbox.publicJob(id).state).toBe('delivered'));
    expect(recovered.outbox.publicJob(id).attempts).toBe(2);
  });

  it('holds retries while paused, retains the subscription during pruning and resumes explicitly', async () => {
    let now = Date.now(); let healthy = false; const send = vi.fn(async () => { if (!healthy) throw new WebhookHttpError(503); return true; });
    const f = database(':memory:', { now: () => now, random: () => 0.5, delaysMs: [1000], deliver: send });
    const made = f.manager.createOutgoing(root, { name: 'managed', table: 'source', url: 'https://example.com/hook' }); const id = String(made.webhook.id);
    f.store.createRecord('source', { value: 'pending during pause' }); await vi.waitFor(() => expect(state(f).state).toBe('retry'));
    f.manager.configure(root, id, { enabled: false }); f.store.pruneEvents(1);
    expect(f.store.getSubscription(id)).toBeTruthy(); now += 2000; f.outbox.wake();
    await vi.waitFor(() => expect(state(f).state).toBe('blocked')); expect(send).toHaveBeenCalledTimes(1);
    healthy = true; f.manager.configure(root, id, { enabled: true });
    await vi.waitFor(() => expect(state(f).state).toBe('delivered')); expect(send).toHaveBeenCalledTimes(2);
  });

  it('retains permanent failures, emits one alert without alert recursion and permits explicit retry', async () => {
    let healthy = false; const f = database(':memory:', { deliver: async () => { if (!healthy) throw new WebhookHttpError(400); return true; } }); seed(f);
    f.store.createSubscription({ id: 'sub_alert_sink', table: 'agentbase_alerts', webhookUrl: 'https://example.com/failing-alert-sink' });
    f.store.createRecord('source', { value: 'retained' });
    await vi.waitFor(() => expect(f.outbox.list().filter(j => j.state === 'failed')).toHaveLength(2));
    expect(f.store.readRecords('agentbase_alerts').rows).toHaveLength(1);
    const source = f.outbox.list().find(j => j.table_name === 'source')!; expect(source.last_error).toBe('http_400');
    healthy = true; f.outbox.retry(source.id);
    await vi.waitFor(() => expect(f.outbox.publicJob(source.id).state).toBe('delivered'));
    expect(f.outbox.attempts(source.id)).toHaveLength(2); expect(() => f.outbox.retry(source.id)).toThrow('confirmada');
    expect(JSON.stringify(f.manager.deliveries(root))).not.toContain('retained');
    const reader = { id: 'reader', name: 'reader', role: 'read_only' as const, isRootAdmin: false, permissions: buildPermissionsFromRole('read_only') };
    expect(() => f.manager.delivery(reader, source.id, true)).toThrow();
  });

  it('exhausts its retry budget without losing payloads and blocks changes of destination', async () => {
    let now = Date.now(); const send = vi.fn(async () => { throw new WebhookHttpError(503); });
    const f = database(':memory:', { now: () => now, random: () => 0.5, delaysMs: [100], deliver: send }); const sub = seed(f);
    f.store.createRecord('source', { value: 'saved for operator' }); await vi.waitFor(() => expect(state(f).state).toBe('retry'));
    now += 101; f.outbox.wake(); await vi.waitFor(() => expect(state(f).state).toBe('failed'));
    expect(state(f).attempts).toBe(2); expect(f.store.readRecords('agentbase_alerts').rows[0].code).toBe('webhook_delivery_exhausted');
    f.store.createSubscription({ ...sub, table: 'source', webhookUrl: 'https://different.example.com/should-not-receive-old-data' });
    expect(() => f.outbox.retry(state(f).id)).toThrow('destino original'); expect(send).toHaveBeenCalledTimes(2);
  });

  it('uses leases to prevent two workers from sending the same pending job simultaneously', async () => {
    const path = directory(); let release!: () => void; const barrier = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn(async () => { await barrier; return true; });
    const first = database(path, { deliver: send }); seed(first); first.store.createRecord('source', { value: 'one delivery' });
    const second = database(path, { deliver: send });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1)); release();
    await vi.waitFor(() => expect(state(first).state).toBe('delivered')); expect(state(first).attempts).toBe(1);
    expect(state(second).state).toBe('delivered');
  });

  it('ignores a stale acknowledgement after another worker recovers an expired lease', async () => {
    const path = directory(); let now = Date.now(); let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const firstSend = vi.fn(async () => { await barrier; throw new WebhookHttpError(503); });
    const first = database(path, { now: () => now, leaseMs: 100, deliver: firstSend }); seed(first);
    first.store.createRecord('source', { value: 'lease recovery' }); await vi.waitFor(() => expect(firstSend).toHaveBeenCalledTimes(1));
    now += 101; const second = database(path, { now: () => now, deliver: async () => true });
    await vi.waitFor(() => expect(state(second).state).toBe('delivered')); release(); await first.close();
    expect(state(second).state).toBe('delivered'); expect(state(second).attempts).toBe(2);
  });
});
