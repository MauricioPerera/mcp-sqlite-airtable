import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { applyBaseTemplate, listBaseTemplates } from '../src/airtable/templates.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';

describe('Plantillas de Bases (CRM, Kanban, Inventario)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function setupEngine() {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub);
    cleanups.push(() => {
      airtable.dispose();
      store.close();
    });
    return { store, hub, airtable };
  }

  it('lista las 3 plantillas oficiales y las despliega juntas con datos de ejemplo', () => {
    const templates = listBaseTemplates();
    expect(templates.map((t) => t.id)).toEqual(['crm', 'kanban', 'inventory']);

    const { airtable } = setupEngine();

    // 1. CRM
    const crm = applyBaseTemplate(airtable, {
      templateId: 'crm',
      includeSampleData: true,
    });
    expect(crm.tables.map((t) => t.slug)).toEqual([
      'accounts',
      'contacts',
      'deals',
      'activities',
    ]);
    expect(crm.seededRecords).toEqual({
      accounts: 2,
      contacts: 2,
      deals: 3,
      activities: 1,
    });

    const accounts = airtable.readRecords('crm', 'accounts').rows;
    const acme = accounts.find((a) => a.name === 'Acme Latam')!;
    expect(acme.deal_count).toBe(2);
    expect(acme.pipeline_total).toBe(17000);

    const kanbanDealsView = crm.views.find((v) => v.name === 'Pipeline Kanban')!;
    const dealGroups = airtable.queryView(kanbanDealsView.id).groups!;
    expect(dealGroups.won).toHaveLength(1);
    expect(dealGroups.won[0].weighted_amount).toBe(12000);
    expect(dealGroups.won[0].account_name).toBe('Acme Latam');

    const wonDealId = dealGroups.won[0].id as number;
    expect(airtable.listComments('crm', 'deals', wonDealId)).toHaveLength(1);

    // 2. Kanban
    const kanban = applyBaseTemplate(airtable, {
      templateId: 'kanban',
      includeSampleData: true,
    });
    expect(kanban.seededRecords).toEqual({ sprints: 1, tasks: 3 });

    const sprint = airtable.readRecords('kanban', 'sprints').rows[0];
    expect(sprint.task_count).toBe(3);
    expect(sprint.committed_points).toBe(15);

    const tasksBoard = kanban.views.find((v) => v.name === 'Tablero Kanban')!;
    const taskGroups = airtable.queryView(tasksBoard.id).groups!;
    expect(taskGroups.in_progress[0].effort_badge).toBe('XL');

    // Marcar tarea como bloqueada -> dispara comentario automático
    const inProgressId = taskGroups.in_progress[0].id as number;
    airtable.updateRecord('kanban', 'tasks', inProgressId, { blocked: true });
    expect(airtable.listComments('kanban', 'tasks', inProgressId)).toHaveLength(1);

    // 3. Inventario
    const inv = applyBaseTemplate(airtable, {
      templateId: 'inventory',
      includeSampleData: true,
    });
    expect(inv.seededRecords).toEqual({
      suppliers: 2,
      products: 3,
      restock_alerts: 1,
    });

    const lowStockView = inv.views.find((v) => v.name === 'Stock Bajo')!;
    const lowStock = airtable.queryView(lowStockView.id);
    expect(lowStock.total).toBe(1);
    expect(lowStock.rows[0].sku).toBe('PER-200');
    expect(lowStock.rows[0].margin).toBe(50);
    expect(lowStock.rows[0].inventory_value).toBe(90);

    const alerts = airtable.readRecords('inventory', 'restock_alerts').rows;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].current_stock).toBe(2);
    expect(alerts[0].status).toBe('open');
  });

  it('expone at_list_templates, at_apply_template y sqlite://templates vía MCP 2026-07-28', async () => {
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
      { name: 'templates-e2e-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl)));

    cleanups.push(async () => {
      await client.close();
      await httpHandle.close();
      store.close();
    });

    const listRes = await client.callTool({
      name: 'at_list_templates',
      arguments: {},
    });
    const listed = (listRes.structuredContent as { templates: Array<{ id: string }> })
      .templates;
    expect(listed.map((t) => t.id)).toEqual(['crm', 'kanban', 'inventory']);

    const readTpl = await client.readResource({ uri: 'sqlite://templates' });
    const tplJson = JSON.parse(
      (readTpl.contents[0] as { text: string }).text,
    ) as { templates: Array<{ id: string }> };
    expect(tplJson.templates).toHaveLength(3);

    const applyRes = await client.callTool({
      name: 'at_apply_template',
      arguments: {
        templateId: 'crm',
        baseId: 'sales_crm',
        baseName: 'Ventas Latam',
        includeSampleData: true,
      },
    });
    const applied = applyRes.structuredContent as {
      base: { id: string; name: string };
      seededRecords: Record<string, number>;
    };
    expect(applied.base.id).toBe('sales_crm');
    expect(applied.seededRecords.deals).toBe(3);

    const baseSchemaRes = await client.readResource({ uri: 'sqlite://bases/sales_crm' });
    const schemaJson = JSON.parse(
      (baseSchemaRes.contents[0] as { text: string }).text,
    ) as { tables: Array<{ slug: string }> };
    expect(schemaJson.tables.map((t) => t.slug)).toContain('deals');
  });
});
