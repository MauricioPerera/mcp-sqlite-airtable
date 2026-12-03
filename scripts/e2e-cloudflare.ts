import assert from 'node:assert/strict';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { EventLogClient } from '../src/client/eventLogClient.js';
import type { EventOccurrence } from '../src/types.js';

interface E2EOptions {
  baseUrl: string;
  token: string;
  workspaceId: string;
}

function parseArgs(argv: string[]): E2EOptions {
  let baseUrl = process.env.MCP_URL ?? '';
  let token = process.env.MCP_API_TOKEN ?? '';
  let workspaceId = process.env.MCP_WORKSPACE_ID ?? `e2e_${Date.now()}`;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') {
      baseUrl = argv[++i] ?? baseUrl;
    } else if (arg === '--token') {
      token = argv[++i] ?? token;
    } else if (arg === '--workspace') {
      workspaceId = argv[++i] ?? workspaceId;
    } else if (arg.startsWith('-')) {
      throw new Error(`Flag desconocida: ${arg}. Usa --url, --token, --workspace.`);
    }
  }

  if (!baseUrl) {
    throw new Error(
      'Falta la URL del Worker. Pasa --url https://<tu-worker>.workers.dev o define $env:MCP_URL.',
    );
  }
  baseUrl = baseUrl.replace(/\/+$/, '');
  if (baseUrl.endsWith('/mcp')) {
    baseUrl = baseUrl.slice(0, -4);
  }

  if (!token) {
    throw new Error(
      'Falta MCP_API_TOKEN. Pasa --token <secreto> o define $env:MCP_API_TOKEN.',
    );
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) {
    throw new Error(`Workspace inválido "${workspaceId}".`);
  }

  return { baseUrl, token, workspaceId };
}

function waitFor<T>(
  predicate: () => T | undefined | null | false,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const start = Date.now();
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timeout (${timeoutMs} ms) esperando: ${label}`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function runStep(name: string, fn: () => Promise<string | void>): Promise<void> {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    console.log(`✔ [PASS] ${name} (${ms} ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    const ms = Date.now() - t0;
    console.error(`✖ [FAIL] ${name} (${ms} ms): ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

async function callToolChecked(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const msg = res.content
      ?.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c)))
      .join(' ');
    throw new Error(`${name} devolvió error: ${msg}`);
  }
  return (res.structuredContent ?? {}) as Record<string, unknown>;
}

async function connectMcpClient(mcpUrl: string, token: string, clientName: string): Promise<Client> {
  const client = new Client(
    { name: clientName, version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

interface RestSseWatcher {
  waitForSubstring: (needle: string, timeoutMs: number) => Promise<void>;
  getBuffer: () => string;
  close: () => Promise<void>;
}

async function openRestSseWatcher(url: string, token: string): Promise<RestSseWatcher> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  });
  if (res.status !== 200 || !res.body) {
    throw new Error(`SSE REST esperaba 200, obtuvo ${res.status}`);
  }
  const ctype = res.headers.get('content-type') ?? '';
  assert.ok(ctype.includes('text/event-stream'), `Content-Type SSE inesperado: ${ctype}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let pumpError: unknown = null;

  const pumpPromise = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        pumpError = err;
      }
    }
  })();

  return {
    async waitForSubstring(needle: string, timeoutMs: number): Promise<void> {
      await waitFor(
        () => {
          if (pumpError) {
            throw pumpError;
          }
          return buffer.includes(needle);
        },
        timeoutMs,
        `SSE REST contiene "${needle}"`,
      );
    },
    getBuffer: () => buffer,
    async close(): Promise<void> {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pumpPromise.catch(() => {});
    },
  };
}

async function main(): Promise<void> {
  const { baseUrl, token, workspaceId } = parseArgs(process.argv.slice(2));
  const rootHealthUrl = `${baseUrl}/health`;
  const wsHealthUrl = `${baseUrl}/w/${workspaceId}/health`;
  const wsMcpUrl = `${baseUrl}/w/${workspaceId}/mcp`;
  const wsApiUrl = `${baseUrl}/w/${workspaceId}/api/v1`;
  const startedAt = Date.now();

  console.log('');
  console.log(`=== E2E en vivo Cloudflare Worker ===`);
  console.log(`Target:    ${baseUrl}`);
  console.log(`Workspace: ${workspaceId} (aislado)`);
  console.log('');

  let client1: Client | undefined;
  let client2: Client | undefined;
  let readerClient: Client | undefined;
  let readerToken = '';
  let streamClient: EventLogClient | undefined;
  let listenClient: EventLogClient | undefined;
  const streamEvents: EventOccurrence[] = [];
  const listenEvents: EventOccurrence[] = [];
  let sqliteRowId: number | undefined;
  let airtableDealId: number | undefined;
  const baseId = 'e2e_crm';

  try {
    // 1. Auth fail-closed & Health
    await runStep('1. Auth Bearer fail-closed (401) + Health en workspace aislado (200)', async () => {
      const noAuth = await fetch(rootHealthUrl);
      assert.equal(noAuth.status, 401, 'GET /health sin token debe devolver 401');

      const badAuth = await fetch(rootHealthUrl, {
        headers: { Authorization: 'Bearer token-invalido-0000' },
      });
      assert.equal(badAuth.status, 401, 'GET /health con token inválido debe devolver 401');

      const badWs = await fetch(`${baseUrl}/w/bad workspace!/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(badWs.status, 400, 'Workspace inválido debe devolver 400');

      const okHealth = await fetch(wsHealthUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(okHealth.status, 200, `GET /w/${workspaceId}/health debe devolver 200`);
      const body = (await okHealth.json()) as {
        status: string;
        runtime: string;
        protocolRevision: string;
        extensions: string[];
      };
      assert.equal(body.status, 'ok');
      assert.equal(body.runtime, 'cloudflare-workers-agents');
      assert.equal(body.protocolRevision, '2026-07-28');
      assert.ok(body.extensions.includes('io.modelcontextprotocol/events'));
      return `runtime=${body.runtime}, rev=${body.protocolRevision}`;
    });

    // 2. Handshake MCP 2026-07-28 & descubrimiento de herramientas/recursos
    await runStep('2. Handshake MCP 2026-07-28 e inventario (61 tools, auth_whoami)', async () => {
      client1 = await connectMcpClient(wsMcpUrl, token, 'cf-e2e-agent-1');
      const toolsRes = await client1.listTools();
      const resourcesRes = await client1.listResources();
      assert.equal(toolsRes.tools.length, 61, `Esperadas 61 tools, recibidas ${toolsRes.tools.length}`);
      assert.ok(resourcesRes.resources.length >= 1, 'Debe listar recursos MCP');
      const whoami = (await callToolChecked(client1, 'auth_whoami', {})) as {
        principal: { isRootAdmin: boolean };
      };
      assert.equal(whoami.principal.isRootAdmin, true);
      return `${toolsRes.tools.length} tools, ${resourcesRes.resources.length} resources, rootAdmin=true`;
    });

    // 3. Cliente reactivo modo 'stream' (SEP-3415 events/stream SSE, 0 polling)
    await runStep('3. Conectar EventLogClient en modo stream (SEP-3415 SSE sin polling)', async () => {
      streamClient = new EventLogClient({
        url: wsMcpUrl,
        mode: 'stream',
        token,
        operations: ['create', 'update'],
        reconnect: false,
        clientName: 'cf-e2e-stream',
      });
      streamClient.on('event', (ev) => streamEvents.push(ev));
      await streamClient.start();
      return 'SSE active recibido';
    });

    // 4. Cliente reactivo modo 'listen' (MCP 2026-07-28 subscriptions/listen)
    await runStep('4. Conectar EventLogClient en modo listen (subscriptions/listen)', async () => {
      listenClient = new EventLogClient({
        url: wsMcpUrl,
        mode: 'listen',
        token,
        table: 'e2e_orders',
        operations: ['create', 'update'],
        reconnect: false,
        clientName: 'cf-e2e-listen',
      });
      listenClient.on('event', (ev) => listenEvents.push(ev));
      await listenClient.start();
      return 'subscriptions/listen active';
    });

    // 5. SQLite CRUD + Seguridad SQL (bloqueo de tablas internas)
    await runStep('5. SQLite CRUD completo + bloqueo SQL sobre _mcp_subscriptions', async () => {
      assert.ok(client1);
      await callToolChecked(client1, 'sqlite_create_table', {
        table: 'e2e_orders',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'customer', type: 'TEXT', notNull: true },
          { name: 'total', type: 'REAL', notNull: true },
          { name: 'status', type: 'TEXT', notNull: true },
        ],
      });

      const created = (await callToolChecked(client1, 'sqlite_create_record', {
        table: 'e2e_orders',
        data: { customer: 'Ada Lovelace', total: 150, status: 'pending' },
      })) as { row: { id: number } };
      sqliteRowId = created.row.id;

      await callToolChecked(client1, 'sqlite_update_records', {
        table: 'e2e_orders',
        filters: [{ column: 'id', operator: 'eq', value: sqliteRowId }],
        data: { status: 'paid', total: 200 },
      });

      const safeQuery = (await callToolChecked(client1, 'sqlite_query_readonly', {
        sql: 'SELECT customer, total, status FROM e2e_orders',
      })) as { rows: Array<{ status: string }> };
      assert.equal(safeQuery.rows[0]?.status, 'paid');

      const blockedQuery = await client1.callTool({
        name: 'sqlite_query_readonly',
        arguments: { sql: 'SELECT * FROM _mcp_subscriptions' },
      });
      assert.equal(blockedQuery.isError, true, 'Consulta a _mcp_subscriptions debió bloquearse');
      return `rowId=${sqliteRowId}, SQL guard OK`;
    });

    // 6. Airtable Headless: bases, link/lookup/rollup/formula, vistas y automatizaciones
    await runStep('6. Airtable Headless (bases, link/lookup/rollup/formula, vistas y automatizaciones)', async () => {
      assert.ok(client1);
      await client1.callTool({
        name: 'at_create_base',
        arguments: { id: baseId, name: 'CRM E2E Cloudflare' },
      });

      await client1.callTool({
        name: 'at_create_table',
        arguments: {
          baseId,
          slug: 'clients',
          name: 'Clientes',
          fields: [
            { name: 'name', type: 'text', required: true },
            { name: 'tier', type: 'single_select', options: { choices: ['pro', 'enterprise'] } },
          ],
        },
      });

      await client1.callTool({
        name: 'at_create_table',
        arguments: {
          baseId,
          slug: 'deals',
          name: 'Oportunidades',
          fields: [
            { name: 'title', type: 'text', required: true },
            { name: 'client', type: 'link', options: { targetTable: 'clients' } },
            {
              name: 'client_tier',
              type: 'lookup',
              options: { linkField: 'client', targetField: 'tier' },
            },
            { name: 'amount', type: 'currency', required: true },
            { name: 'with_tax', type: 'formula', options: { expression: 'amount * 1.16' } },
          ],
        },
      });

      await client1.callTool({
        name: 'at_create_view',
        arguments: {
          baseId,
          table: 'deals',
          name: 'Grandes Cuentas',
          type: 'grid',
          filters: [{ column: 'amount', operator: 'gte', value: 500 }],
        },
      });

      await client1.callTool({
        name: 'at_create_automation',
        arguments: {
          baseId,
          name: 'Comentar trato ganado',
          trigger: {
            table: 'deals',
            operations: ['create'],
          },
          actions: [
            {
              type: 'add_comment',
              author: 'e2e-bot',
              body: 'Trato creado: {{after.title}} ({{after.amount}})',
            },
          ],
        },
      });

      const clientRec = await client1.callTool({
        name: 'at_create_record',
        arguments: {
          baseId,
          table: 'clients',
          data: { name: 'Acme Edge', tier: 'enterprise' },
        },
      });
      const clientRecId = (clientRec.structuredContent as { row: { id: number } }).row.id;

      const dealRec = await client1.callTool({
        name: 'at_create_record',
        arguments: {
          baseId,
          table: 'deals',
          data: { title: 'Contrato Edge', client: clientRecId, amount: 1000 },
        },
      });
      const dealRow = (dealRec.structuredContent as { row: { id: number; client_tier: string; with_tax: number } }).row;
      airtableDealId = dealRow.id;
      assert.equal(dealRow.client_tier, 'enterprise', 'Lookup debió hidratar tier="enterprise"');
      assert.ok(Math.abs(dealRow.with_tax - 1160) < 0.01, `Fórmula esperaba 1160, obtuvo ${dealRow.with_tax}`);

      const commentsRes = await client1.callTool({
        name: 'at_list_comments',
        arguments: { baseId, table: 'deals', rowId: airtableDealId },
      });
      const comments = (commentsRes.structuredContent as { comments: Array<{ body: string }> }).comments;
      assert.ok(
        comments.some((c) => c.body.includes('Contrato Edge')),
        'La automatización debió añadir un comentario automáticamente',
      );
      return `dealId=${airtableDealId}, formula=1160, lookup=enterprise, comentario automático OK`;
    });

    // 7. Verificar eventos push en vivo (stream SSE y listen) + log persistido
    await runStep('7. Verificación de eventos push en vivo (stream + listen) y log SQLite', async () => {
      assert.ok(client1);
      await waitFor(
        () =>
          streamEvents.some((e) => e.data.table === 'e2e_orders' && e.data.operation === 'update'),
        10_000,
        'evento e2e_orders update vía SEP-3415 stream SSE',
      );
      await waitFor(
        () =>
          listenEvents.some((e) => e.data.table === 'e2e_orders' && e.data.operation === 'create') &&
          listenEvents.some((e) => e.data.table === 'e2e_orders' && e.data.operation === 'update'),
        10_000,
        'eventos e2e_orders create/update vía subscriptions/listen',
      );

      const pollRes = await client1.callTool({
        name: 'events_poll',
        arguments: { table: 'e2e_orders', limit: 20 },
      });
      const polled = (pollRes.structuredContent as { events: unknown[] }).events;
      assert.ok(polled.length >= 2, 'events_poll debe devolver los eventos persistidos en DO SQLite');

      return `stream=${streamEvents.length} evts, listen=${listenEvents.length} evts, log=${polled.length}`;
    });

    // 8. Persistencia en Durable Object tras reconectar un cliente nuevo
    await runStep('8. Persistencia real en Durable Object SQLite tras nueva conexión MCP', async () => {
      await client1?.close();
      client1 = undefined;

      client2 = await connectMcpClient(wsMcpUrl, token, 'cf-e2e-agent-2');
      const readOrders = (await callToolChecked(client2, 'sqlite_read_records', {
        table: 'e2e_orders',
        filters: [{ column: 'id', operator: 'eq', value: sqliteRowId }],
      })) as { rows: Array<{ customer: string; status: string }> };
      assert.equal(readOrders.rows.length, 1);
      assert.equal(readOrders.rows[0].customer, 'Ada Lovelace');
      assert.equal(readOrders.rows[0].status, 'paid');

      const getDeal = await client2.callTool({
        name: 'at_get_record',
        arguments: { baseId, table: 'deals', id: airtableDealId },
      });
      const deal = (getDeal.structuredContent as { row: { title: string; client_tier: string } }).row;
      assert.equal(deal.title, 'Contrato Edge');
      assert.equal(deal.client_tier, 'enterprise');
      return 'Datos SQLite y Airtable persistidos tras reconexión';
    });

    // 9. RBAC Multi-Agente en vivo en Durable Object
    await runStep('9. RBAC multi-agente en Durable Object (usuario read_only, tablas permitidas y bloqueos)', async () => {
      assert.ok(client2);
      const createdUser = (await callToolChecked(client2, 'auth_create_user', {
        name: 'e2e_reader',
        role: 'read_only',
        description: 'Agente E2E de solo lectura acotado a e2e_orders y e2e_crm.deals',
        permissions: {
          allowedTables: ['e2e_orders', 'e2e_crm.deals'],
        },
      })) as { token: string; user: { id: string; role: string } };

      readerToken = createdUser.token;
      assert.ok(readerToken.startsWith('mcp_u_'), 'Token de usuario debe iniciar con mcp_u_');

      readerClient = await connectMcpClient(wsMcpUrl, readerToken, 'cf-e2e-reader');
      const whoami = (await callToolChecked(readerClient, 'auth_whoami', {})) as {
        principal: { name: string; role: string; isRootAdmin: boolean };
      };
      assert.equal(whoami.principal.name, 'e2e_reader');
      assert.equal(whoami.principal.role, 'read_only');
      assert.equal(whoami.principal.isRootAdmin, false);

      const allowedOrders = (await callToolChecked(readerClient, 'sqlite_read_records', {
        table: 'e2e_orders',
      })) as { rows: Array<{ customer: string }> };
      assert.ok(allowedOrders.rows.some((r) => r.customer === 'Ada Lovelace'));

      const allowedDeals = (await callToolChecked(readerClient, 'at_read_records', {
        baseId,
        table: 'deals',
      })) as { rows: Array<{ title: string }> };
      assert.ok(allowedDeals.rows.some((r) => r.title === 'Contrato Edge'));

      const writeDenied = await readerClient.callTool({
        name: 'sqlite_create_record',
        arguments: { table: 'e2e_orders', data: { customer: 'Intruso', total: 1, status: 'bad' } },
      });
      assert.equal(writeDenied.isError, true, 'read_only no debe poder crear registros');

      const clientTableDenied = await readerClient.callTool({
        name: 'at_read_records',
        arguments: { baseId, table: 'clients' },
      });
      assert.equal(clientTableDenied.isError, true, 'No debe poder leer tabla no autorizada (clients)');

      const sqlDenied = await readerClient.callTool({
        name: 'sqlite_query_readonly',
        arguments: { sql: 'SELECT * FROM e2e_orders' },
      });
      assert.equal(sqlDenied.isError, true, 'read_only sin allowRawSql no debe ejecutar SQL crudo');

      return `userId=${createdUser.user.id}, lecturas permitidas OK, escrituras/tablas restringidas bloqueadas`;
    });

    // 10. API REST Headless (/api/v1/*) + SSE en vivo en Cloudflare
    await runStep('10. API REST Headless (/api/v1/*) + CSV + SSE en vivo respetando RBAC', async () => {
      assert.ok(readerToken);
      const readerHeaders = { Authorization: `Bearer ${readerToken}` };
      const adminJsonHeaders = {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      };

      const specRes = await fetch(`${wsApiUrl}/openapi.json`, { headers: readerHeaders });
      assert.equal(specRes.status, 200, 'GET /api/v1/openapi.json debe responder 200');
      const specJson = (await specRes.json()) as { openapi: string };
      assert.equal(specJson.openapi, '3.1.0');

      const meRes = await fetch(`${wsApiUrl}/me`, { headers: readerHeaders });
      assert.equal(meRes.status, 200, 'GET /api/v1/me debe responder 200');
      const meJson = (await meRes.json()) as { principal: { name: string; role: string } };
      assert.equal(meJson.principal.name, 'e2e_reader');
      assert.equal(meJson.principal.role, 'read_only');

      const dealsRes = await fetch(
        `${wsApiUrl}/bases/${baseId}/tables/deals/records?expandLinks=true`,
        { headers: readerHeaders },
      );
      assert.equal(dealsRes.status, 200, 'GET /api/v1/bases/.../deals/records debe responder 200');
      const dealsJson = (await dealsRes.json()) as { rows: Array<{ title: string }> };
      assert.ok(dealsJson.rows.some((r) => r.title === 'Contrato Edge'));

      const deniedClientsRes = await fetch(
        `${wsApiUrl}/bases/${baseId}/tables/clients/records`,
        { headers: readerHeaders },
      );
      assert.equal(deniedClientsRes.status, 403, 'GET /api/v1/.../clients/records debe devolver 403 por RBAC');

      const csvRes = await fetch(`${wsApiUrl}/bases/${baseId}/tables/deals/export?format=csv`, {
        headers: readerHeaders,
      });
      assert.equal(csvRes.status, 200, 'Export CSV REST debe responder 200');
      assert.ok((csvRes.headers.get('content-type') ?? '').includes('text/csv'));
      const csvBody = await csvRes.text();
      assert.ok(csvBody.includes('Contrato Edge'));

      const restWriteDenied = await fetch(`${wsApiUrl}/tables/e2e_orders/records`, {
        method: 'POST',
        headers: {
          ...readerHeaders,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ data: { customer: 'Bloqueado', total: 10, status: 'bad' } }),
      });
      assert.equal(restWriteDenied.status, 403, 'POST REST con token read_only debe devolver 403');

      const restSse = await openRestSseWatcher(
        `${wsApiUrl}/events/stream?table=e2e_orders&heartbeatMs=0`,
        readerToken,
      );
      try {
        await restSse.waitForSubstring('event: active', 8_000);

        const postOrderRes = await fetch(`${wsApiUrl}/tables/e2e_orders/records`, {
          method: 'POST',
          headers: adminJsonHeaders,
          body: JSON.stringify({
            data: { customer: 'Rest Headless', total: 333, status: 'new' },
          }),
        });
        assert.equal(postOrderRes.status, 201, 'POST /api/v1/tables/e2e_orders/records con root debe responder 201');

        await restSse.waitForSubstring('Rest Headless', 10_000);
        assert.ok(restSse.getBuffer().includes('event: db_event'));
      } finally {
        await restSse.close();
      }

      const filteredRes = await fetch(
        `${wsApiUrl}/tables/e2e_orders/records?filter=customer:eq:Rest%20Headless`,
        { headers: readerHeaders },
      );
      assert.equal(filteredRes.status, 200);
      const filteredJson = (await filteredRes.json()) as {
        rows: Array<{ customer: string; total: number }>;
      };
      assert.equal(filteredJson.rows.length, 1);
      assert.equal(filteredJson.rows[0].total, 333);

      return 'OpenAPI + /me + deals expandLinks + 403 RBAC + CSV + POST 201 + SSE REST push OK';
    });

    // 11. Revocación inmediata de usuario + limpieza ordenada de recursos de prueba
    await runStep('11. Revocación inmediata de usuario (401) + limpieza de base y registros', async () => {
      await readerClient?.close();
      readerClient = undefined;
      await streamClient?.stop();
      streamClient = undefined;
      await listenClient?.stop();
      listenClient = undefined;

      if (client2) {
        const delRes = (await callToolChecked(client2, 'auth_delete_user', {
          user: 'e2e_reader',
        })) as { deleted: boolean };
        assert.equal(delRes.deleted, true, 'auth_delete_user debe eliminar al usuario E2E');

        const revokedRes = await fetch(`${wsApiUrl}/me`, {
          headers: { Authorization: `Bearer ${readerToken}` },
        });
        assert.equal(revokedRes.status, 401, 'Token de usuario eliminado debe devolver 401 inmediato');

        await client2.callTool({
          name: 'at_delete_base',
          arguments: { id: baseId },
        });
        await client2.callTool({
          name: 'sqlite_delete_records',
          arguments: { table: 'e2e_orders', allowDeleteAll: true },
        });
      }
      return 'Usuario revocado (401) y artefactos E2E limpiados';
    });

    console.log('');
    console.log(`✅ E2E COMPLETO EXITOSO en ${Date.now() - startedAt} ms (workspace="${workspaceId}")`);
    console.log('');
  } finally {
    await streamClient?.stop().catch(() => {});
    await listenClient?.stop().catch(() => {});
    await readerClient?.close().catch(() => {});
    await client1?.close().catch(() => {});
    await client2?.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('');
  console.error('❌ E2E FALLÓ:', err instanceof Error ? err.message : err);
  process.exit(1);
});
