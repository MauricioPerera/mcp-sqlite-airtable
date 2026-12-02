import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';

function waitFor<T>(
  predicate: () => T | undefined,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<T> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const value = predicate();
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

describe('MCP 2026-07-28 SQLite CRUD & Events E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupServerAndClient() {
    const hub = new EventHub({ allowPrivateWebhooks: true });
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const httpHandle: HttpServerHandle = await startHttpServer({
      store,
      hub,
      host: '127.0.0.1',
      port: 0,
    });

    const client = new Client(
      { name: 'e2e-test-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl));
    await client.connect(transport);

    cleanups.push(async () => {
      await client.close();
      await httpHandle.close();
      store.close();
    });

    return { store, hub, httpHandle, client };
  }

  it('negotiates MCP 2026-07-28, performs full CRUD, and pushes filtered subscriptions/listen updates', async () => {
    const { httpHandle, client } = await setupServerAndClient();

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(client.getProtocolEra()).toBe('modern');

    const caps = client.getServerCapabilities();
    expect(caps?.resources?.subscribe).toBe(true);
    expect(caps?.resources?.listChanged).toBe(true);
    expect(caps?.extensions?.['io.modelcontextprotocol/events']).toBeDefined();

    // Check /health endpoint
    const healthRes = await fetch(`${httpHandle.url}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { protocolRevision: string };
    expect(healthJson.protocolRevision).toBe('2026-07-28');

    // 1. Create table via MCP tool
    await client.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'orders',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'customer', type: 'TEXT', notNull: true },
          { name: 'status', type: 'TEXT', notNull: true },
          { name: 'amount', type: 'REAL', notNull: true },
        ],
      },
    });

    // 2. Create a filtered subscription via MCP tool
    const subRes = await client.callTool({
      name: 'events_subscribe',
      arguments: {
        name: 'high-value-paid-orders',
        table: 'orders',
        operations: ['create', 'update'],
        filters: [
          { column: 'status', operator: 'eq', value: 'paid' },
          { column: 'amount', operator: 'gte', value: 100 },
        ],
        matchTarget: 'after',
      },
    });

    const subData = subRes.structuredContent as {
      subscription: { id: string; resourceUri: string };
    };
    const subUri = subData.subscription.resourceUri;

    // 3. Open native 2026-07-28 subscriptions/listen SSE stream
    const updatedUris: string[] = [];
    client.setNotificationHandler('notifications/resources/updated', (notif) => {
      updatedUris.push(notif.params.uri);
    });

    const listenSub = await client.listen({
      resourceSubscriptions: [subUri],
      resourcesListChanged: true,
    });
    cleanups.push(() => listenSub.close());

    expect(listenSub.honoredFilter.resourceSubscriptions).toEqual([subUri]);

    // 4. Insert non-matching record (amount: 50) -> should NOT trigger subUri
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: {
        table: 'orders',
        data: { customer: 'SmallBuyer', status: 'paid', amount: 50 },
      },
    });

    // Brief wait to ensure spurious notifications are not sent
    await new Promise((r) => setTimeout(r, 120));
    expect(updatedUris).not.toContain(subUri);

    // 5. Insert matching record (status: paid, amount: 250) -> MUST push notification to subUri
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: {
        table: 'orders',
        data: { customer: 'EnterpriseCo', status: 'paid', amount: 250 },
      },
    });

    await waitFor(() => updatedUris.find((u) => u === subUri));
    expect(updatedUris).toContain(subUri);

    // 6. Read subscription resource URI to inspect matched events
    const readSub = await client.readResource({ uri: subUri });
    const text = (readSub.contents[0] as { text: string }).text;
    const parsedSubFeed = JSON.parse(text) as {
      events: Array<{ operation: string; after: { customer: string; amount: number } }>;
    };
    expect(parsedSubFeed.events).toHaveLength(1);
    expect(parsedSubFeed.events[0].operation).toBe('create');
    expect(parsedSubFeed.events[0].after.customer).toBe('EnterpriseCo');

    // 7. Update record 1 from amount=50 to amount=175 -> matches filter now
    updatedUris.length = 0;
    await client.callTool({
      name: 'sqlite_update_records',
      arguments: {
        table: 'orders',
        id: 1,
        data: { amount: 175 },
      },
    });

    await waitFor(() => updatedUris.find((u) => u === subUri));

    // 8. Delete record 2 -> verify CRUD read & delete
    const delRes = await client.callTool({
      name: 'sqlite_delete_records',
      arguments: {
        table: 'orders',
        id: 2,
      },
    });
    expect((delRes.structuredContent as { deletedCount: number }).deletedCount).toBe(1);

    const remaining = await client.callTool({
      name: 'sqlite_read_records',
      arguments: { table: 'orders' },
    });
    expect((remaining.structuredContent as { total: number }).total).toBe(1);
  });

  it('supports SEP-3415 JSON-RPC methods (events/list, events/subscribe, events/poll, events/unsubscribe) and signed webhooks', async () => {
    const { httpHandle, client } = await setupServerAndClient();

    // Start local webhook receiver server
    const receivedWebhooks: Array<{
      headers: Record<string, string | string[] | undefined>;
      rawBody: string;
      parsed: {
        subscriptionId: string;
        event: { name: string; data: { table: string; after: { name: string } } };
      };
    }> = [];

    const webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedWebhooks.push({
          headers: req.headers,
          rawBody,
          parsed: JSON.parse(rawBody),
        });
        res.writeHead(200);
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => webhookServer.close(() => resolve())),
    );
    const whAddr = webhookServer.address();
    const whPort = typeof whAddr === 'object' && whAddr ? whAddr.port : 0;
    const webhookUrl = `http://127.0.0.1:${whPort}/hook`;
    const secret = 'super-secret-hmac-key';

    // Helper to invoke raw 2026-07-28 JSON-RPC requests against /mcp
    const rpcCall = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await fetch(httpHandle.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': {
                name: 'sep-3415-tester',
                version: '1.0.0',
              },
            },
            ...params,
          },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result: Record<string, unknown> };
    };

    // 1. events/list
    const listRes = await rpcCall('events/list', {}, 1);
    const eventTypes = listRes.result.eventTypes as Array<{ name: string }>;
    expect(eventTypes.map((e) => e.name)).toContain('sqlite.record.created');

    // 2. Create users table
    await client.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'users',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'name', type: 'TEXT', notNull: true },
          { name: 'role', type: 'TEXT', notNull: true },
        ],
      },
    });

    // 3. events/subscribe with webhook delivery
    const subRes = await rpcCall(
      'events/subscribe',
      {
        name: 'sqlite.record.created',
        arguments: {
          table: 'users',
          filters: [{ column: 'role', operator: 'eq', value: 'admin' }],
        },
        delivery: {
          mode: 'webhook',
          url: webhookUrl,
          secret,
        },
        ttlMs: 60000,
      },
      2,
    );
    const subId = subRes.result.id as string;
    const cursor0 = subRes.result.cursor as string;

    // 4. Create non-matching + matching user
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'users', data: { name: 'Bob', role: 'viewer' } },
    });
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'users', data: { name: 'Alice', role: 'admin' } },
    });

    // 5. Verify signed webhook arrived only for Alice
    const hook = await waitFor(() => receivedWebhooks[0]);
    expect(receivedWebhooks).toHaveLength(1);
    expect(hook.parsed.subscriptionId).toBe(subId);
    expect(hook.parsed.event.name).toBe('sqlite.record.created');
    expect(hook.parsed.event.data.after.name).toBe('Alice');

    const ts = String(hook.headers['x-mcp-timestamp']);
    const expectedSig = `sha256=${createHmac('sha256', secret)
      .update(`${ts}.${hook.rawBody}`, 'utf8')
      .digest('hex')}`;
    expect(hook.headers['x-mcp-signature']).toBe(expectedSig);

    // 6. events/poll
    const pollRes = await rpcCall(
      'events/poll',
      {
        name: 'sqlite.record.created',
        arguments: {
          table: 'users',
          filters: [{ column: 'role', operator: 'eq', value: 'admin' }],
        },
        cursor: cursor0,
      },
      3,
    );
    const polled = pollRes.result.events as Array<{ data: { after: { name: string } } }>;
    expect(polled).toHaveLength(1);
    expect(polled[0].data.after.name).toBe('Alice');

    // 7. events/unsubscribe
    const unsubRes = await rpcCall('events/unsubscribe', { id: subId }, 4);
    expect(unsubRes.result.unsubscribed).toBe(true);
  });

  it('streams matching events live over SEP-3415 events/stream SSE', async () => {
    const { httpHandle, client } = await setupServerAndClient();

    await client.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'alerts',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'severity', type: 'TEXT', notNull: true },
          { name: 'message', type: 'TEXT', notNull: true },
        ],
      },
    });

    const controller = new AbortController();
    cleanups.push(() => controller.abort());

    const streamRes = await fetch(httpHandle.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'events/stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'stream-alerts-1',
        method: 'events/stream',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': {
              name: 'sep-3415-stream-tester',
              version: '1.0.0',
            },
          },
          name: 'sqlite.record.created',
          arguments: {
            table: 'alerts',
            filters: [{ column: 'severity', operator: 'eq', value: 'critical' }],
          },
          heartbeatMs: 0,
        },
      }),
      signal: controller.signal,
    });

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const events: Array<{ method?: string; params?: Record<string, unknown> }> = [];

    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          const frames = sseBuffer.split(/\r?\n\r?\n/);
          sseBuffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length > 0) {
              const payload = dataLines.join('\n');
              if (payload) {
                events.push(JSON.parse(payload));
              }
            }
          }
        }
      } catch {
        // Expected on abort cleanup
      }
    })();

    // Wait for notifications/events/active
    await waitFor(() =>
      events.find((e) => e.method === 'notifications/events/active'),
    );

    // Non-matching info alert -> should not be pushed
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: {
        table: 'alerts',
        data: { severity: 'info', message: 'heartbeat ok' },
      },
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(events.filter((e) => e.method === 'notifications/events/event')).toHaveLength(0);

    // Matching critical alert -> MUST be pushed on stream
    await client.callTool({
      name: 'sqlite_create_record',
      arguments: {
        table: 'alerts',
        data: { severity: 'critical', message: 'disk full' },
      },
    });

    const pushed = await waitFor(() =>
      events.find((e) => e.method === 'notifications/events/event'),
    );
    const evData = (pushed.params as { event: { data: { after: { message: string } } } })
      .event.data;
    expect(evData.after.message).toBe('disk full');

    controller.abort();
    await pump;
  });
});
