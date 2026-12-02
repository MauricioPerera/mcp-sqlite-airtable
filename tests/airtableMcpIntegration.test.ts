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

describe('Airtable Headless MCP E2E (2026-07-28)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('permite al agente gestionar bases, tablas enlazadas, vistas observables por subscriptions/listen y automatizaciones', async () => {
    const hub = new EventHub();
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
      { name: 'airtable-agent-e2e', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl)));

    cleanups.push(async () => {
      await client.close();
      await httpHandle.close();
      store.close();
    });

    // 1. Crear Base lógica "crm"
    await client.callTool({
      name: 'at_create_base',
      arguments: { id: 'crm', name: 'CRM Ventas' },
    });

    // 2. Crear tablas enlazadas: accounts y opportunities (con lookup y fórmula)
    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'accounts',
        fields: [
          { name: 'name', type: 'text', required: true },
          { name: 'tier', type: 'single_select', options: { choices: ['standard', 'enterprise'] } },
        ],
      },
    });

    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'opportunities',
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'account', type: 'link', options: { targetTable: 'accounts', multiple: false } },
          { name: 'stage', type: 'single_select', options: { choices: ['lead', 'won', 'lost'] } },
          { name: 'amount', type: 'currency', required: true },
          { name: 'account_tier', type: 'lookup', options: { linkField: 'account', targetField: 'tier' } },
          { name: 'commission', type: 'formula', options: { expression: 'ROUND(amount * 0.1, 2)' } },
        ],
      },
    });

    const accRes = await client.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'crm',
        table: 'accounts',
        data: { name: 'Globex', tier: 'enterprise' },
      },
    });
    const accountId = (accRes.structuredContent as { row: { id: number } }).row.id;

    // 3. Crear Vista guardada (stage == won) y suscribirse por subscriptions/listen
    const viewRes = await client.callTool({
      name: 'at_create_view',
      arguments: {
        baseId: 'crm',
        table: 'opportunities',
        name: 'Ganadas Enterprise',
        type: 'grid',
        filters: [{ column: 'stage', operator: 'eq', value: 'won' }],
      },
    });
    const view = (viewRes.structuredContent as { view: { id: string; resourceUri: string } }).view;

    // 4. Crear Automatización que agrega comentario cuando una oportunidad pasa a "won"
    const autoRes = await client.callTool({
      name: 'at_create_automation',
      arguments: {
        baseId: 'crm',
        name: 'Comentar oportunidad ganada',
        trigger: {
          table: 'opportunities',
          operations: ['create', 'update'],
          filters: [{ column: 'stage', operator: 'eq', value: 'won' }],
          matchTarget: 'after',
        },
        actions: [
          {
            type: 'add_comment',
            author: 'sales-bot',
            body: 'Cerrado ganado por {{after.amount}} (comisión {{after.commission}})',
          },
        ],
      },
    });
    const automation = (
      autoRes.structuredContent as { automation: { id: string; resourceUri: string } }
    ).automation;

    const updatedUris: string[] = [];
    client.setNotificationHandler('notifications/resources/updated', (notif) => {
      updatedUris.push(notif.params.uri);
    });

    const listenSub = await client.listen({
      resourceSubscriptions: [view.resourceUri, automation.resourceUri],
    });
    cleanups.push(() => listenSub.close());

    // 5. Crear oportunidad "lead" -> NO debe disparar ni vista ni automatización
    await client.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'crm',
        table: 'opportunities',
        data: { title: 'Piloto', account: accountId, stage: 'lead', amount: 500 },
      },
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(updatedUris).toHaveLength(0);

    // 6. Crear oportunidad "won" -> DEBE notificar vista y automatización por push
    const wonRes = await client.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'crm',
        table: 'opportunities',
        data: { title: 'Licencia Global', account: accountId, stage: 'won', amount: 2000 },
      },
    });
    const wonId = (wonRes.structuredContent as { row: { id: number } }).row.id;

    await waitFor(() =>
      updatedUris.includes(view.resourceUri) && updatedUris.includes(automation.resourceUri)
        ? true
        : undefined,
    );

    // 7. Leer recurso de la vista y de runs de automatización
    const readView = await client.readResource({ uri: view.resourceUri });
    const viewPayload = JSON.parse(
      (readView.contents[0] as { text: string }).text,
    ) as { total: number; rows: Array<{ account_tier: string; commission: number }> };
    expect(viewPayload.total).toBe(1);
    expect(viewPayload.rows[0].account_tier).toBe('enterprise');
    expect(viewPayload.rows[0].commission).toBe(200);

    const readRuns = await client.readResource({ uri: automation.resourceUri });
    const runsPayload = JSON.parse(
      (readRuns.contents[0] as { text: string }).text,
    ) as { runs: Array<{ status: string }> };
    expect(runsPayload.runs).toHaveLength(1);
    expect(runsPayload.runs[0].status).toBe('success');

    const commentsRes = await client.callTool({
      name: 'at_list_comments',
      arguments: { baseId: 'crm', table: 'opportunities', rowId: wonId },
    });
    const comments = (commentsRes.structuredContent as { comments: Array<{ body: string }> })
      .comments;
    expect(comments[0].body).toContain('comisión 200');
  });
});
