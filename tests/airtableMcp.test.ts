import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';
import { evaluateFormula } from '../src/airtable/formulaEngine.js';

describe('Airtable Headless Full MCP Surface & Edge Cases (EGM-B6, EGM-M1, EGM-M8, EGM-N1..N4)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupMcp() {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub);
    const httpHandle: HttpServerHandle = await startHttpServer({
      store,
      hub,
      airtable,
      host: '127.0.0.1',
      port: 0,
    });

    const client = new Client(
      { name: 'airtable-full-e2e', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl)));

    cleanups.push(async () => {
      await client.close();
      await httpHandle.close();
      store.close();
    });

    return { store, hub, airtable, client };
  }

  it('ejercita el ciclo completo at_* (bases, campos, upsert, batch, import/export, vistas, comentarios y automatizaciones)', async () => {
    const { client } = await setupMcp();

    // 1. Base & schema
    await client.callTool({
      name: 'at_create_base',
      arguments: { id: 'pm', name: 'Project Management', description: 'Base E2E' },
    });
    const listBases = await client.callTool({ name: 'at_list_bases', arguments: {} });
    expect((listBases.structuredContent as { bases: Array<{ id: string }> }).bases.map((b) => b.id)).toContain('pm');

    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'pm',
        slug: 'tasks',
        fields: [
          { name: 'code', type: 'text', required: true, unique: true },
          { name: 'title', type: 'text', required: true },
          { name: 'done', type: 'checkbox' },
          { name: 'due_date', type: 'date' },
          { name: 'points', type: 'number' },
          { name: 'notes', type: 'text' },
        ],
      },
    });

    // 2. add/update/delete field + cascada en vista
    await client.callTool({
      name: 'at_add_field',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        field: { name: 'priority', type: 'number', defaultValue: 1 },
      },
    });

    const viewCreate = await client.callTool({
      name: 'at_create_view',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        name: 'Prioritarias',
        filters: [{ column: 'priority', operator: 'gte', value: 1 }],
        sorts: [{ column: 'priority', direction: 'desc' }],
        visibleFields: ['code', 'title', 'priority'],
        groupBy: 'priority',
      },
    });
    const viewId = (viewCreate.structuredContent as { view: { id: string } }).view.id;

    // Renombrar campo priority -> urgency y verificar cascada en la vista
    await client.callTool({
      name: 'at_update_field',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        fieldName: 'priority',
        newName: 'urgency',
      },
    });
    const listedViews = await client.callTool({
      name: 'at_list_views',
      arguments: { baseId: 'pm', table: 'tasks' },
    });
    const renamedView = (
      listedViews.structuredContent as {
        views: Array<{ id: string; groupBy: string; filters: Array<{ column: string }> }>;
      }
    ).views.find((v) => v.id === viewId)!;
    expect(renamedView.groupBy).toBe('urgency');
    expect(renamedView.filters[0].column).toBe('urgency');

    // Eliminar campo no primario
    await client.callTool({
      name: 'at_delete_field',
      arguments: { baseId: 'pm', table: 'tasks', fieldName: 'notes' },
    });

    // 3. Upsert, batch create/update, read/get/search, export & import
    const upsert1 = await client.callTool({
      name: 'at_upsert_record',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        matchFields: ['code'],
        data: { code: 'T-1', title: 'Configurar CI', done: false, due_date: '2026-05-01', points: 3, urgency: 2 },
      },
    });
    expect((upsert1.structuredContent as { action: string }).action).toBe('created');

    const upsert2 = await client.callTool({
      name: 'at_upsert_record',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        matchFields: ['code'],
        data: { code: 'T-1', title: 'Configurar CI v2', done: true },
      },
    });
    expect((upsert2.structuredContent as { action: string }).action).toBe('updated');

    const batchCreated = await client.callTool({
      name: 'at_batch_create_records',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        records: [
          { code: 'T-2', title: 'Auditar Seguridad', done: false, urgency: 5 },
          { code: 'T-3', title: 'Publicar Release', done: false, urgency: 1 },
        ],
      },
    });
    const createdRows = (batchCreated.structuredContent as { rows: Array<{ id: number }> }).rows;
    expect(createdRows).toHaveLength(2);

    await client.callTool({
      name: 'at_batch_update_records',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        updates: [{ id: createdRows[0].id, data: { points: 8 } }],
      },
    });

    const qView = await client.callTool({
      name: 'at_query_view',
      arguments: { viewId },
    });
    expect((qView.structuredContent as { total: number }).total).toBe(3);

    await client.callTool({
      name: 'at_update_view',
      arguments: { viewId, name: 'Prioritarias v2' },
    });

    const exportedCsv = await client.callTool({
      name: 'at_export_table',
      arguments: { baseId: 'pm', table: 'tasks', format: 'csv' },
    });
    const csvPayload = exportedCsv.structuredContent as {
      rowCount: number;
      truncated: boolean;
      content: string;
    };
    expect(csvPayload.rowCount).toBe(3);
    expect(csvPayload.truncated).toBe(false);

    // Import CSV válido con upsert + ignoreUnknownFields
    const importRes = await client.callTool({
      name: 'at_import_records',
      arguments: {
        baseId: 'pm',
        table: 'tasks',
        format: 'csv',
        upsertMatchFields: ['code'],
        ignoreUnknownFields: true,
        content: 'code,title,done,extra_ignored\nT-3,Publicar Release Final,true,ignored',
      },
    });
    expect((importRes.structuredContent as { updated: number }).updated).toBe(1);

    // 4. Comentarios incluyendo at_delete_comment y limpieza al borrar registro
    const addCmt = await client.callTool({
      name: 'at_add_comment',
      arguments: { baseId: 'pm', table: 'tasks', rowId: 1, author: 'qa', body: 'Revisado' },
    });
    const commentId = (addCmt.structuredContent as { comment: { id: string } }).comment.id;

    const listCmts = await client.callTool({
      name: 'at_list_comments',
      arguments: { baseId: 'pm', table: 'tasks', rowId: 1 },
    });
    expect((listCmts.structuredContent as { comments: unknown[] }).comments).toHaveLength(1);

    const delCmt = await client.callTool({
      name: 'at_delete_comment',
      arguments: { commentId },
    });
    expect((delCmt.structuredContent as { deleted: boolean }).deleted).toBe(true);

    // 5. Automatizaciones (crear, listar, toggle, runs, borrar)
    const autoRes = await client.callTool({
      name: 'at_create_automation',
      arguments: {
        baseId: 'pm',
        name: 'Comentar completadas',
        trigger: { table: 'tasks', operations: ['update'] },
        actions: [{ type: 'add_comment', author: 'bot', body: 'Actualizada {{after.code}}' }],
      },
    });
    const autoId = (autoRes.structuredContent as { automation: { id: string } }).automation.id;

    await client.callTool({
      name: 'at_update_record',
      arguments: { baseId: 'pm', table: 'tasks', id: 1, data: { title: 'Configurar CI v3' } },
    });

    const runs = await client.callTool({
      name: 'at_list_automation_runs',
      arguments: { automationId: autoId },
    });
    expect((runs.structuredContent as { runs: unknown[] }).runs.length).toBeGreaterThanOrEqual(1);

    await client.callTool({
      name: 'at_toggle_automation',
      arguments: { id: autoId, enabled: false },
    });
    const listAutos = await client.callTool({
      name: 'at_list_automations',
      arguments: { baseId: 'pm' },
    });
    expect((listAutos.structuredContent as { automations: Array<{ enabled: boolean }> }).automations[0].enabled).toBe(false);

    // 6. Recursos MCP Airtable
    const basesRes = await client.readResource({ uri: 'sqlite://bases' });
    expect((basesRes.contents[0] as { text: string }).text).toContain('pm');
    const viewsRes = await client.readResource({ uri: 'sqlite://views' });
    expect((viewsRes.contents[0] as { text: string }).text).toContain(viewId);
    const autosRes = await client.readResource({ uri: 'sqlite://automations' });
    expect((autosRes.contents[0] as { text: string }).text).toContain(autoId);

    // Limpiar automatización, vista, registro y base
    await client.callTool({ name: 'at_delete_automation', arguments: { id: autoId } });
    await client.callTool({ name: 'at_delete_view', arguments: { id: viewId } });
    const delRec = await client.callTool({
      name: 'at_delete_record',
      arguments: { baseId: 'pm', table: 'tasks', id: 1 },
    });
    expect((delRec.structuredContent as { deleted: boolean; row: { done: boolean } }).row.done).toBe(true);

    const schemaRes = await client.callTool({
      name: 'at_get_base_schema',
      arguments: { baseId: 'pm' },
    });
    expect((schemaRes.structuredContent as { base: { id: string } }).base.id).toBe('pm');

    const delBase = await client.callTool({
      name: 'at_delete_base',
      arguments: { id: 'pm' },
    });
    expect((delBase.structuredContent as { deleted: boolean }).deleted).toBe(true);
  });

  it('garantiza atomicidad DDL, validación de fechas/fórmulas, índices >64 chars y rechazo CSV estricto', async () => {
    const { airtable, store } = await setupMcp();

    // 1. Atomicidad de createTable: si un campo falla validación posterior, no deja tabla física ni metadata
    expect(() =>
      airtable.createTable({
        slug: 'broken_tbl',
        fields: [
          { name: 'ok_col', type: 'text' },
          { name: 'bad_formula', type: 'formula', options: { expression: 'IF(1' } },
        ],
      }),
    ).toThrow();
    expect(store.listTables().some((t) => t.name === 'broken_tbl')).toBe(false);

    // 2. Nombres de índice unique largos (>64 caracteres combinados) usan hash corto sin error
    airtable.createBase('very_long_base_identifier_name', 'Larga');
    const longTbl = airtable.createTable({
      baseId: 'very_long_base_identifier_name',
      slug: 'table_with_pretty_long_slug_name',
      fields: [
        { name: 'column_with_long_identifier_for_unique_index', type: 'text', unique: true },
        { name: 'due', type: 'date' },
        { name: 'flag', type: 'checkbox' },
      ],
    });
    expect(longTbl.fields[0].unique).toBe(true);

    // 3. Fecha de calendario imposible ("2026-02-31") rechazada
    expect(() =>
      airtable.createRecord('very_long_base_identifier_name', 'table_with_pretty_long_slug_name', {
        column_with_long_identifier_for_unique_index: 'u1',
        due: '2026-02-31',
      }),
    ).toThrow(/inválida/i);

    // 4. Import CSV estricto rechaza booleano ambiguo y columnas desconocidas
    expect(() =>
      airtable.importRecords(
        'very_long_base_identifier_name',
        'table_with_pretty_long_slug_name',
        'csv',
        'column_with_long_identifier_for_unique_index,flag\nu2,maybe',
      ),
    ).toThrow(/booleano inválido/i);

    expect(() =>
      airtable.importRecords(
        'very_long_base_identifier_name',
        'table_with_pretty_long_slug_name',
        'csv',
        'column_with_long_identifier_for_unique_index,unknown_col\nu2,val',
      ),
    ).toThrow(/desconocida/i);

    // 5. FormulaEngine: null <= 5 es false; notación científica 1e3 == 1000; true == 1
    expect(evaluateFormula('{stock} <= {reorder_point}', { stock: null, reorder_point: 5 })).toBe(false);
    expect(evaluateFormula('1e3 + 2.5e1', {})).toBe(1025);
    expect(evaluateFormula('{active} == 1', { active: true })).toBe(true);
  });

  it('cubre at_read_records, at_get_record, at_search_records, upsert multi_select y cascada formula/lookup/rollup (codebase-2-1/2-2, design-2-5/2-7)', async () => {
    const { client } = await setupMcp();

    await client.callTool({
      name: 'at_create_base',
      arguments: { id: 'crm', name: 'CRM' },
    });

    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'accounts',
        name: 'Cuentas',
        fields: [
          { name: 'company', type: 'text', required: true },
          { name: 'arr', type: 'number' },
          { name: 'arr_double', type: 'formula', options: { expression: 'arr * 2' } },
        ],
      },
    });

    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'deals',
        name: 'Oportunidades',
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'account_link', type: 'link', options: { targetTable: 'accounts' } },
          {
            name: 'account_arr',
            type: 'lookup',
            options: { linkField: 'account_link', targetField: 'arr' },
          },
          {
            name: 'account_arr_sum',
            type: 'rollup',
            options: { linkField: 'account_link', targetField: 'arr', aggregation: 'sum' },
          },
          {
            name: 'tags',
            type: 'multi_select',
            options: {
              choices: ['vip', 'saas'],
            },
          },
        ],
      },
    });

    const acc = await client.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'crm',
        table: 'accounts',
        data: { company: 'Acme Corp', arr: 500 },
      },
    });
    const accId = (acc.structuredContent as { row: { id: number } }).row.id;

    // at_upsert_record con multi_select no duplica en segunda llamada
    const u1 = await client.callTool({
      name: 'at_upsert_record',
      arguments: {
        baseId: 'crm',
        table: 'deals',
        matchFields: ['tags'],
        data: { title: 'Deal 1', account_link: accId, tags: ['vip', 'saas'] },
      },
    });
    expect((u1.structuredContent as { action: string }).action).toBe('created');

    const u2 = await client.callTool({
      name: 'at_upsert_record',
      arguments: {
        baseId: 'crm',
        table: 'deals',
        matchFields: ['tags'],
        data: { title: 'Deal 1 Renovado', account_link: accId, tags: ['vip', 'saas'] },
      },
    });
    expect((u2.structuredContent as { action: string }).action).toBe('updated');
    const dealId = (u2.structuredContent as { row: { id: number } }).row.id;

    // at_read_records, at_get_record, at_search_records explícitos
    const readRes = await client.callTool({
      name: 'at_read_records',
      arguments: { baseId: 'crm', table: 'deals' },
    });
    expect((readRes.structuredContent as { total: number }).total).toBe(1);

    const getRes = await client.callTool({
      name: 'at_get_record',
      arguments: { baseId: 'crm', table: 'deals', id: dealId },
    });
    expect((getRes.structuredContent as { row: { title: string } }).row.title).toBe(
      'Deal 1 Renovado',
    );

    const searchRes = await client.callTool({
      name: 'at_search_records',
      arguments: { baseId: 'crm', table: 'deals', query: 'Renovado' },
    });
    expect((searchRes.structuredContent as { matches: unknown[] }).matches).toHaveLength(1);

    // No se puede eliminar arr mientras una fórmula sin llaves o lookup cruzado depende de él
    const blockedDel = await client.callTool({
      name: 'at_delete_field',
      arguments: { baseId: 'crm', table: 'accounts', fieldName: 'arr' },
    });
    expect(blockedDel.isError).toBe(true);

    // Renombrar arr -> annual_revenue actualiza fórmula (arr_double) y lookup/rollup en deals
    const renamed = await client.callTool({
      name: 'at_update_field',
      arguments: {
        baseId: 'crm',
        table: 'accounts',
        fieldName: 'arr',
        newName: 'annual_revenue',
      },
    });
    expect(renamed.isError).toBeFalsy();

    const refreshedDeal = await client.callTool({
      name: 'at_get_record',
      arguments: { baseId: 'crm', table: 'deals', id: dealId },
    });
    const dealRow = refreshedDeal.structuredContent as {
      row: { account_arr: number; account_arr_sum: number };
    };
    expect(dealRow.row.account_arr).toBe(500);
    expect(dealRow.row.account_arr_sum).toBe(500);

    const refreshedAcc = await client.callTool({
      name: 'at_get_record',
      arguments: { baseId: 'crm', table: 'accounts', id: accId },
    });
    expect((refreshedAcc.structuredContent as { row: { arr_double: number } }).row.arr_double).toBe(
      1000,
    );

    // at_delete_table falla mientras accounts tiene inbound link desde deals, pero elimina al quitarlo;
    // sqlite_drop_table sobre tabla física at_* delega en deleteTable y limpia metadatos _mcp_tables.
    const blockedTableDel = await client.callTool({
      name: 'at_delete_table',
      arguments: { baseId: 'crm', table: 'accounts' },
    });
    expect(blockedTableDel.isError).toBe(true);

    const schemaBefore = await client.callTool({
      name: 'at_get_base_schema',
      arguments: { baseId: 'crm' },
    });
    const dealsTable = (schemaBefore.structuredContent as { tables: Array<{ slug: string; physicalTable: string }> }).tables.find(
      (t) => t.slug === 'deals',
    )!;

    const dropDealsViaSqlite = await client.callTool({
      name: 'sqlite_drop_table',
      arguments: { table: dealsTable.physicalTable },
    });
    expect(dropDealsViaSqlite.isError).toBeFalsy();
    expect((dropDealsViaSqlite.structuredContent as { dropped: boolean }).dropped).toBe(true);

    const delAccounts = await client.callTool({
      name: 'at_delete_table',
      arguments: { baseId: 'crm', table: 'accounts' },
    });
    expect(delAccounts.isError).toBeFalsy();
    expect((delAccounts.structuredContent as { deleted: boolean }).deleted).toBe(true);

    const schemaAfter = await client.callTool({
      name: 'at_get_base_schema',
      arguments: { baseId: 'crm' },
    });
    expect((schemaAfter.structuredContent as { tables: unknown[] }).tables).toHaveLength(0);
  });
});
