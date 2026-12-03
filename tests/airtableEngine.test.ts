import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { UiStore } from '../src/ui/uiStore.js';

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

describe('AirtableEngine (Alternativa Headless a Airtable)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function setupEngine() {
    const hub = new EventHub({ allowPrivateWebhooks: true });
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

  it('soporta múltiples Bases aisladas con tablas del mismo slug sin colisión', () => {
    const { airtable } = setupEngine();

    airtable.createBase('crm', 'CRM Comercial');
    airtable.createBase('ops', 'Operaciones');

    const crmClients = airtable.createTable({
      baseId: 'crm',
      slug: 'items',
      fields: [{ name: 'name', type: 'text', required: true }],
    });
    const opsAssets = airtable.createTable({
      baseId: 'ops',
      slug: 'items',
      fields: [{ name: 'serial', type: 'text', required: true }],
    });

    expect(crmClients.physicalTable).toBe('crm__items');
    expect(opsAssets.physicalTable).toBe('ops__items');

    airtable.createRecord('crm', 'items', { name: 'Cliente Alfa' });
    airtable.createRecord('ops', 'items', { serial: 'SRV-001' });

    expect(airtable.readRecords('crm', 'items').rows[0].name).toBe('Cliente Alfa');
    expect(airtable.readRecords('ops', 'items').rows[0].serial).toBe('SRV-001');
  });

  it('valida campos ricos, relaciones link/lookup/rollup, fórmulas y evolución de esquema', () => {
    const { airtable } = setupEngine();

    airtable.createTable({
      slug: 'clients',
      fields: [
        { name: 'name', type: 'text', required: true },
        { name: 'email', type: 'email', unique: true },
        { name: 'tier', type: 'single_select', options: { choices: ['free', 'pro', 'vip'] } },
        { name: 'tags', type: 'multi_select', options: { choices: ['b2b', 'latam', 'ai'] } },
        { name: 'active', type: 'checkbox', defaultValue: true },
        { name: 'score', type: 'rating', options: { max: 5 } },
      ],
    });

    airtable.createTable({
      slug: 'deals',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'client', type: 'link', options: { targetTable: 'clients', multiple: false } },
        { name: 'amount', type: 'currency', required: true },
        { name: 'tax_rate', type: 'percent', defaultValue: 0.16 },
        {
          name: 'client_email',
          type: 'lookup',
          options: { linkField: 'client', targetField: 'email' },
        },
        {
          name: 'total_with_tax',
          type: 'formula',
          options: { expression: 'ROUND(amount * (1 + tax_rate), 2)' },
        },
      ],
    });

    // Agregar rollup en clients hacia deals (requiere crear campo después o relación)
    // Validación negativa de campos ricos
    expect(() =>
      airtable.createRecord('default', 'clients', { name: 'Mal', email: 'no-email' }),
    ).toThrow(/email/i);
    expect(() =>
      airtable.createRecord('default', 'clients', { name: 'Mal', tier: 'unknown' }),
    ).toThrow(/single_select/i);
    expect(() =>
      airtable.createRecord('default', 'clients', { name: 'Mal', score: 9 }),
    ).toThrow(/rating/i);

    const c1 = airtable.createRecord('default', 'clients', {
      name: 'Acme',
      email: 'ops@acme.example',
      tier: 'vip',
      tags: ['b2b', 'ai'],
      score: 5,
    });
    expect(c1.row.active).toBe(true);
    expect(c1.row.tags).toEqual(['b2b', 'ai']);

    // Link referencial inválido
    expect(() =>
      airtable.createRecord('default', 'deals', {
        title: 'Bad Deal',
        client: 999,
        amount: 100,
      }),
    ).toThrow(/Referencia inválida/i);

    const deal = airtable.createRecord(
      'default',
      'deals',
      {
        title: 'Contrato Anual',
        client: c1.row.id,
        amount: 1000,
      },
      { expandLinks: true },
    );

    expect(deal.row.client_email).toBe('ops@acme.example');
    expect(deal.row.total_with_tax).toBe(1160);
    expect((deal.row.client_expanded as { name: string }).name).toBe('Acme');

    // Rollup desde clients con enlace múltiple
    airtable.addField('default', 'clients', {
      name: 'deals_list',
      type: 'link',
      options: { targetTable: 'deals', multiple: true },
    });
    airtable.addField('default', 'clients', {
      name: 'total_pipeline',
      type: 'rollup',
      options: { linkField: 'deals_list', targetField: 'amount', aggregation: 'sum' },
    });
    airtable.addField('default', 'clients', {
      name: 'deal_count',
      type: 'rollup',
      options: { linkField: 'deals_list', aggregation: 'count' },
    });

    const updatedClient = airtable.updateRecord('default', 'clients', c1.row.id as number, {
      deals_list: [deal.row.id],
    });
    expect(updatedClient.row.total_pipeline).toBe(1000);
    expect(updatedClient.row.deal_count).toBe(1);

    // Evolución de esquema: renombrar en cascada a lookups cruzados y bloquear borrado hasta retirar dependiente
    airtable.updateField('default', 'clients', 'email', { newName: 'work_email' });
    expect(airtable.getRecord('default', 'clients', c1.row.id as number)?.work_email).toBe(
      'ops@acme.example',
    );
    expect(airtable.getRecord('default', 'deals', deal.row.id as number)?.client_email).toBe(
      'ops@acme.example',
    );
    expect(() => airtable.deleteField('default', 'clients', 'work_email')).toThrow(/deals\.client_email/);
    airtable.deleteField('default', 'deals', 'client_email');
    const afterDrop = airtable.deleteField('default', 'clients', 'work_email');
    expect(afterDrop.fields.some((f) => f.name === 'work_email')).toBe(false);
  });

  it('soporta vistas guardadas (grid/kanban), batch, upsert, búsqueda, comentarios e import/export CSV/JSON', () => {
    const { airtable } = setupEngine();

    airtable.createTable({
      slug: 'tasks',
      fields: [
        { name: 'code', type: 'text', required: true, unique: true },
        { name: 'title', type: 'text', required: true },
        { name: 'stage', type: 'single_select', options: { choices: ['todo', 'doing', 'done'] } },
        { name: 'points', type: 'number', defaultValue: 1 },
      ],
    });

    airtable.batchCreateRecords('default', 'tasks', [
      { code: 'T-1', title: 'Diseñar API', stage: 'done', points: 5 },
      { code: 'T-2', title: 'Implementar MCP', stage: 'doing', points: 8 },
      { code: 'T-3', title: 'Escribir pruebas', stage: 'todo', points: 3 },
    ]);

    // Upsert (actualiza existente y crea nuevo)
    const up1 = airtable.upsertRecord('default', 'tasks', ['code'], {
      code: 'T-2',
      title: 'Implementar MCP v2',
      stage: 'doing',
      points: 13,
    });
    expect(up1.action).toBe('updated');

    const up2 = airtable.upsertRecord('default', 'tasks', ['code'], {
      code: 'T-4',
      title: 'Publicar',
      stage: 'todo',
      points: 2,
    });
    expect(up2.action).toBe('created');

    // Vista Kanban agrupada por stage
    const kanban = airtable.createView({
      tableSlug: 'tasks',
      name: 'Tablero Sprint',
      type: 'kanban',
      groupBy: 'stage',
      filters: [{ column: 'points', operator: 'gte', value: 2 }],
      sorts: [{ column: 'points', direction: 'desc' }],
      visibleFields: ['code', 'title', 'stage', 'points'],
    });

    const viewRes = airtable.queryView(kanban.id);
    expect(viewRes.total).toBe(4);
    expect(viewRes.groups?.doing).toHaveLength(1);
    expect(viewRes.groups?.todo).toHaveLength(2);
    expect(viewRes.groups?.todo[0].code).toBe('T-3');

    // Búsqueda y comentarios
    expect(airtable.searchRecords('default', 'MCP v2')).toHaveLength(1);
    airtable.addComment('default', 'tasks', up1.row.id as number, 'agente-qa', 'Revisado OK');
    expect(airtable.listComments('default', 'tasks', up1.row.id as number)).toHaveLength(1);

    // Exportar CSV e importar en otra tabla
    const exportedCsv = airtable.exportTable('default', 'tasks', 'csv');
    expect(exportedCsv.rowCount).toBe(4);
    expect(exportedCsv.content).toContain('T-2,Implementar MCP v2,doing,13');

    airtable.createTable({
      slug: 'tasks_backup',
      fields: [
        { name: 'code', type: 'text', required: true, unique: true },
        { name: 'title', type: 'text', required: true },
        { name: 'stage', type: 'text' },
        { name: 'points', type: 'number' },
      ],
    });
    const imported = airtable.importRecords('default', 'tasks_backup', 'csv', exportedCsv.content, {
      upsertMatchFields: ['code'],
    });
    expect(imported.created).toBe(4);
  });

  it('ejecuta automatizaciones reactivas (crear/comentar/webhook HMAC) y corta bucles infinitos por maxDepth', async () => {
    const { airtable } = setupEngine();

    const receivedWebhooks: Array<{ headers: Record<string, string | string[] | undefined>; raw: string }> = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedWebhooks.push({
          headers: req.headers,
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;

    airtable.createTable({
      slug: 'tickets',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'priority', type: 'single_select', options: { choices: ['low', 'high'] } },
      ],
    });
    airtable.createTable({
      slug: 'audit_log',
      fields: [
        { name: 'ticket_id', type: 'text', required: true },
        { name: 'summary', type: 'text', required: true },
      ],
    });

    const autoHigh = airtable.automations.createAutomation({
      baseId: 'default',
      name: 'Escalar tickets high',
      trigger: {
        table: 'tickets',
        operations: ['create'],
        filters: [{ column: 'priority', operator: 'eq', value: 'high' }],
        matchTarget: 'after',
      },
      actions: [
        {
          type: 'create_record',
          table: 'audit_log',
          data: {
            ticket_id: '{{event.rowId}}',
            summary: 'Ticket urgente: {{after.title}}',
          },
        },
        {
          type: 'add_comment',
          author: 'auto-triage',
          body: 'Escalado automáticamente ({{after.title}})',
        },
        {
          type: 'webhook',
          url: `http://127.0.0.1:${port}/auto`,
          secret: 'auto-secret',
        },
      ],
    });

    const ticket = airtable.createRecord('default', 'tickets', {
      title: 'Caída en producción',
      priority: 'high',
    });

    const logs = airtable.readRecords('default', 'audit_log');
    expect(logs.total).toBe(1);
    expect(logs.rows[0].summary).toBe('Ticket urgente: Caída en producción');

    const comments = airtable.listComments('default', 'tickets', ticket.row.id as number);
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe('auto-triage');

    const runs = airtable.automations.listRuns(autoHigh.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');

    const hook = await waitFor(() => receivedWebhooks[0]);
    const ts = String(hook.headers['x-mcp-timestamp']);
    const expectedSig = `sha256=${createHmac('sha256', 'auto-secret')
      .update(`${ts}.${hook.raw}`, 'utf8')
      .digest('hex')}`;
    expect(hook.headers['x-mcp-signature']).toBe(expectedSig);

    // Prueba anti-bucles: tabla que se auto-inserta en cascada con maxDepth=2
    airtable.createTable({
      slug: 'ping_loop',
      fields: [{ name: 'step', type: 'number', required: true }],
    });
    const loopAuto = airtable.automations.createAutomation({
      baseId: 'default',
      name: 'Bucle controlado',
      maxDepth: 2,
      trigger: {
        table: 'ping_loop',
        operations: ['create'],
        filters: [],
        matchTarget: 'after',
      },
      actions: [
        {
          type: 'create_record',
          table: 'ping_loop',
          data: { step: 99 },
        },
      ],
    });

    airtable.createRecord('default', 'ping_loop', { step: 1 });
    expect(airtable.readRecords('default', 'ping_loop').total).toBe(3); // inicial + depth 1 + depth 2
    const loopRuns = airtable.automations.listRuns(loopAuto.id);
    expect(loopRuns.some((r) => r.status === 'skipped_depth')).toBe(true);
  });

  it('limpia enlaces colgantes al eliminar registro y cascada esquema en _mcp_ui_pages y deleteTable', () => {
    const { store, airtable } = setupEngine();
    const uiStore = new UiStore(store.getDriver());

    airtable.createBase('crm_cascade', 'CRM Cascade');
    airtable.createTable({
      baseId: 'crm_cascade',
      slug: 'accounts',
      fields: [{ name: 'name', type: 'text', required: true }],
    });
    airtable.createTable({
      baseId: 'crm_cascade',
      slug: 'deals',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'primary_account', type: 'link', options: { targetTable: 'accounts', multiple: false } },
        { name: 'all_accounts', type: 'link', options: { targetTable: 'accounts', multiple: true } },
        { name: 'stage', type: 'text' },
      ],
    });

    const acc1 = airtable.createRecord('crm_cascade', 'accounts', { name: 'Acme' }).row;
    const acc2 = airtable.createRecord('crm_cascade', 'accounts', { name: 'Beta' }).row;
    const deal = airtable.createRecord('crm_cascade', 'deals', {
      title: 'Mega Deal',
      primary_account: acc1.id,
      all_accounts: [acc1.id, acc2.id],
      stage: 'open',
    }).row;

    // Borrar acc1 limpia tanto single-link (NULL) como multi-link (quita acc1.id del array)
    const delAcc1 = airtable.deleteRecord('crm_cascade', 'accounts', acc1.id as number);
    expect(delAcc1.deleted).toBe(true);
    const dealAfter = airtable.getRecord('crm_cascade', 'deals', deal.id as number)!;
    expect(dealAfter.primary_account).toBeNull();
    expect(dealAfter.all_accounts).toEqual([String(acc2.id)]);

    // Crear vista + páginas UI para verificar cascada en updateField, deleteField, deleteView y deleteTable
    const view = airtable.createView({
      baseId: 'crm_cascade',
      tableSlug: 'deals',
      name: 'Open Deals',
      visibleFields: ['title', 'stage'],
    });
    const page = uiStore.createPage({
      slug: 'deals-ui',
      type: 'kanban',
      title: 'Deals UI',
      baseId: 'crm_cascade',
      table: 'deals',
      accessMode: 'authenticated',
      viewId: view.id,
      groupBy: 'stage',
      visibleFields: ['title', 'stage'],
      forcedFilters: [{ column: 'stage', operator: 'eq', value: 'open' }],
      allowCreate: true,
      allowUpdate: true,
      allowDelete: false,
      liveSse: true,
      pageSize: 25,
    });

    // Renombrar stage -> pipeline_stage actualiza _mcp_ui_pages
    airtable.updateField('crm_cascade', 'deals', 'stage', { newName: 'pipeline_stage' });
    let updatedPage = uiStore.getPageById(page.id)!;
    expect(updatedPage.groupBy).toBe('pipeline_stage');
    expect(updatedPage.visibleFields).toEqual(['title', 'pipeline_stage']);
    expect(updatedPage.forcedFilters[0].column).toBe('pipeline_stage');

    // Eliminar vista limpia viewId en _mcp_ui_pages
    expect(airtable.deleteView(view.id)).toBe(true);
    updatedPage = uiStore.getPageById(page.id)!;
    expect(updatedPage.viewId).toBeUndefined();

    // Eliminar campo pipeline_stage limpia forcedFilters, visibleFields y groupBy en _mcp_ui_pages
    airtable.deleteField('crm_cascade', 'deals', 'pipeline_stage');
    updatedPage = uiStore.getPageById(page.id)!;
    expect(updatedPage.groupBy).toBeUndefined();
    expect(updatedPage.visibleFields).toEqual(['title']);
    expect(updatedPage.forcedFilters).toEqual([]);

    // No se puede eliminar accounts mientras deals tenga campos link hacia accounts
    expect(() => airtable.deleteTable('crm_cascade', 'accounts')).toThrow(/enlaza hacia ella/i);

    // Eliminar tabla deals borra metadatos y página UI asociada, luego permite borrar accounts y base
    const delDeals = airtable.deleteTable('crm_cascade', 'deals');
    expect(delDeals.deleted).toBe(true);
    expect(uiStore.getPageById(page.id)).toBeNull();
    expect(airtable.deleteTable('crm_cascade', 'accounts').deleted).toBe(true);
    expect(airtable.deleteBase('crm_cascade').deleted).toBe(true);
  });
});
