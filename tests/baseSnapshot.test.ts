import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { AuthStore } from '../src/auth/authStore.js';
import { UiStore } from '../src/ui/uiStore.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';
import { exportBaseSnapshot, importBaseSnapshot, parseBaseSnapshot } from '../src/airtable/baseSnapshot.js';

describe('Base Snapshot Export & Import (at_export_base / at_import_base)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupMcpServer() {
    const hub = new EventHub({ allowPrivateWebhooks: true });
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub);
    const authStore = new AuthStore(store.getDriver());
    const uiStore = new UiStore(store.getDriver());
    const rootToken = 'snapshot_root_secret_token_01';
    const srv: HttpServerHandle = await startHttpServer({
      store,
      hub,
      airtable,
      authStore,
      uiStore,
      host: '127.0.0.1',
      port: 0,
      apiToken: rootToken,
    });

    const connectClient = async (token: string, name = 'client') => {
      const client = new Client({ name, version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      cleanups.push(() => client.close().catch(() => {}));
      return client;
    };

    cleanups.push(async () => {
      await srv.close();
      airtable.dispose();
      store.close();
    });

    return { hub, store, airtable, authStore, uiStore, srv, rootToken, connectClient };
  }

  it('exporta e importa vía MCP esquema completo relacional, auto-enlaces, ciclos, vistas, UI HTMX, comentarios y redacta secretos sin disparar automatizaciones', async () => {
    const { airtable, uiStore, rootToken, connectClient } = await setupMcpServer();
    const admin = await connectClient(rootToken, 'admin');

    // Crear base con auto-enlace, relación bidireccional cíclica, lookup, rollup, fórmula, vistas, UI y automatizaciones
    airtable.createBase('crm_src', 'CRM Origen', 'Base principal');
    airtable.createTable({
      baseId: 'crm_src',
      slug: 'accounts',
      name: 'Cuentas',
      primaryField: 'name',
      fields: [{ name: 'name', type: 'text', required: true }],
    });
    airtable.addField('crm_src', 'accounts', {
      name: 'parent_account',
      type: 'link',
      options: { targetTable: 'accounts', multiple: false },
    });
    airtable.createTable({
      baseId: 'crm_src',
      slug: 'deals',
      name: 'Oportunidades',
      primaryField: 'title',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'amount', type: 'currency', required: true },
        { name: 'account', type: 'link', options: { targetTable: 'accounts', multiple: false } },
        { name: 'co_accounts', type: 'link', options: { targetTable: 'accounts', multiple: true } },
        { name: 'stage', type: 'single_select', options: { choices: ['lead', 'won'] }, defaultValue: 'lead' },
        {
          name: 'account_name',
          type: 'lookup',
          options: { linkField: 'account', targetField: 'name' },
        },
        {
          name: 'weighted',
          type: 'formula',
          options: { expression: 'IF({stage} == "won", {amount}, ROUND({amount} * 0.5, 0))' },
        },
      ],
    });
    // Agregar ciclo accounts.featured_deal -> deals y rollup en accounts
    airtable.addField('crm_src', 'accounts', {
      name: 'featured_deal',
      type: 'link',
      options: { targetTable: 'deals', multiple: false },
    });
    airtable.addField('crm_src', 'accounts', {
      name: 'deals_count',
      type: 'rollup',
      options: { linkField: 'featured_deal', targetField: 'amount', aggregation: 'count' },
    });

    // Insertar filas (incluyendo self-link hacia fila creada después)
    const accParent = airtable.createRecord('crm_src', 'accounts', { name: 'Holding HQ' }).row;
    const accChild = airtable.createRecord('crm_src', 'accounts', {
      name: 'Filial Norte',
      parent_account: accParent.id,
    }).row;
    // Self-link inverso: parent apunta a child después
    const deal1 = airtable.createRecord('crm_src', 'deals', {
      title: 'Contrato Enterprise',
      amount: 1000,
      account: accChild.id,
      co_accounts: [accParent.id, accChild.id],
      stage: 'won',
    }).row;
    airtable.updateRecord('crm_src', 'accounts', accChild.id as number, {
      featured_deal: deal1.id,
    });

    airtable.addComment('crm_src', 'deals', deal1.id as number, 'alice', 'Aprobado por finanzas');

    const wonView = airtable.createView({
      baseId: 'crm_src',
      tableSlug: 'deals',
      name: 'Pipeline Ganado',
      type: 'kanban',
      groupBy: 'stage',
      visibleFields: ['title', 'amount', 'weighted'],
    });

    uiStore.createPage({
      slug: 'src-deals-board',
      type: 'kanban',
      title: 'Tablero Deals',
      baseId: 'crm_src',
      table: 'deals',
      viewId: wonView.id,
      groupBy: 'stage',
      accessMode: 'public_read',
      liveSse: true,
      pageSize: 20,
    });

    airtable.automations.createAutomation({
      baseId: 'crm_src',
      name: 'Notificar Deal',
      trigger: { table: 'deals', operations: ['create'], filters: [], matchTarget: 'after' },
      actions: [
        { type: 'webhook', url: 'https://hooks.example.test/deal', secret: 'super-secret-hmac' },
        { type: 'add_comment', table: 'deals', author: 'bot', body: 'Auto trigger fired' },
      ],
    });

    // 1. Exportar vía at_export_base con UI y comentarios
    const exportRes = await admin.callTool({
      name: 'at_export_base',
      arguments: {
        baseId: 'crm_src',
        includeData: true,
        includeViews: true,
        includeAutomations: true,
        includeComments: true,
        includeUiPages: true,
      },
    });
    expect(exportRes.isError).toBeFalsy();
    const exported = exportRes.structuredContent as {
      snapshot: Record<string, unknown>;
      summary: {
        tableCount: number;
        totalRows: number;
        commentCount: number;
        uiPageCount: number;
        redactedAutomationSecrets: number;
      };
    };
    expect(exported.summary.tableCount).toBe(2);
    expect(exported.summary.totalRows).toBe(3);
    expect(exported.summary.commentCount).toBe(1);
    expect(exported.summary.uiPageCount).toBe(1);
    expect(exported.summary.redactedAutomationSecrets).toBe(1);

    // El secreto webhook debe haberse redactado en el snapshot
    const serialized = JSON.stringify(exported.snapshot);
    expect(serialized).not.toContain('super-secret-hmac');

    // 2. Dry-run antes de importar no debe crear nada
    const dryRes = await admin.callTool({
      name: 'at_import_base',
      arguments: {
        snapshot: exported.snapshot,
        targetBaseId: 'crm_clone',
        mode: 'create_new',
        includeUiPages: true,
        uiSlugPrefix: 'clone-',
        dryRun: true,
      },
    });
    expect(dryRes.isError).toBeFalsy();
    expect((dryRes.structuredContent as { dryRun: boolean; tablesCreated: number; totalRowsImported: number }).dryRun).toBe(true);
    expect((dryRes.structuredContent as { tablesCreated: number }).tablesCreated).toBe(2);
    expect((dryRes.structuredContent as { totalRowsImported: number }).totalRowsImported).toBe(3);
    expect(airtable.getBase('crm_clone')).toBeNull();

    // 3. Importar clon completo en crm_clone
    const importRes = await admin.callTool({
      name: 'at_import_base',
      arguments: {
        snapshot: exported.snapshot,
        targetBaseId: 'crm_clone',
        targetBaseName: 'CRM Clonado',
        mode: 'create_new',
        includeUiPages: true,
        uiSlugPrefix: 'clone-',
      },
    });
    expect(importRes.isError).toBeFalsy();
    const impSummary = importRes.structuredContent as {
      createdBase: boolean;
      tablesCreated: number;
      viewsCreated: number;
      automationsCreated: number;
      uiPagesCreated: number;
      totalRowsImported: number;
      commentsImported: number;
    };
    expect(impSummary.createdBase).toBe(true);
    expect(impSummary.tablesCreated).toBe(2);
    expect(impSummary.viewsCreated).toBe(1);
    expect(impSummary.automationsCreated).toBe(1);
    expect(impSummary.uiPagesCreated).toBe(1);
    expect(impSummary.totalRowsImported).toBe(3);
    expect(impSummary.commentsImported).toBe(1);

    // Validar links, ciclo, lookup/rollup/fórmula, comentarios (sin auto-trigger durante import) y viewId remapeado
    const cloneDeals = airtable.readRecords('crm_clone', 'deals', { expandLinks: true });
    expect(cloneDeals.total).toBe(1);
    expect(cloneDeals.rows[0].account_name).toBe('Filial Norte');
    expect(cloneDeals.rows[0].weighted).toBe(1000);
    expect((cloneDeals.rows[0].co_accounts_expanded as Array<{ name: string }>).map((r) => r.name)).toEqual([
      'Holding HQ',
      'Filial Norte',
    ]);

    const cloneAccounts = airtable.readRecords('crm_clone', 'accounts', { expandLinks: true }).rows;
    const clonedChild = cloneAccounts.find((a) => a.name === 'Filial Norte')!;
    expect((clonedChild.parent_account_expanded as { name: string }).name).toBe('Holding HQ');
    expect((clonedChild.featured_deal_expanded as { title: string }).title).toBe('Contrato Enterprise');
    expect(clonedChild.deals_count).toBe(1);

    const cloneComments = airtable.listComments('crm_clone', 'deals', cloneDeals.rows[0].id as number);
    expect(cloneComments).toHaveLength(1);
    expect(cloneComments[0].body).toBe('Aprobado por finanzas');

    // Al insertar un registro NUEVO tras importar, la automatización clonada sí debe dispararse
    const postImportDeal = airtable.createRecord('crm_clone', 'deals', {
      title: 'Nuevo Post-Import',
      amount: 500,
      account: clonedChild.id,
      stage: 'lead',
    }).row;
    const postComments = airtable.listComments('crm_clone', 'deals', postImportDeal.id as number);
    expect(postComments).toHaveLength(1);
    expect(postComments[0].body).toBe('Auto trigger fired');

    const cloneUi = uiStore.getPageBySlug('clone-src-deals-board')!;
    expect(cloneUi.baseId).toBe('crm_clone');
    expect(cloneUi.viewId).toBeDefined();
    expect(cloneUi.viewId).not.toBe(wonView.id);
    expect(airtable.getView(cloneUi.viewId!)?.baseId).toBe('crm_clone');

    // create_new sobre base ya existente debe fallar
    const dupFail = await admin.callTool({
      name: 'at_import_base',
      arguments: { snapshot: exported.snapshot, targetBaseId: 'crm_clone', mode: 'create_new' },
    });
    expect(dupFail.isError).toBe(true);
  });

  it('remapea IDs desplazados en merge, soporta replace en default y revierte por transacción ante error', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(':memory:', (ev) => hub.publishDbEvent(ev, store.listSubscriptions()));
    const airtable = new AirtableEngine(store, hub);
    cleanups.push(() => {
      airtable.dispose();
      store.close();
    });

    // Base fuente con ID=1 en parent y ID=1 en child
    airtable.createBase('src_b', 'Fuente B');
    airtable.createTable({
      baseId: 'src_b',
      slug: 'parents',
      fields: [{ name: 'title', type: 'text', required: true }],
    });
    airtable.createTable({
      baseId: 'src_b',
      slug: 'children',
      fields: [
        { name: 'label', type: 'text', required: true },
        { name: 'parent', type: 'link', options: { targetTable: 'parents', multiple: false } },
      ],
    });
    const p1 = airtable.createRecord('src_b', 'parents', { title: 'Padre Origen' }).row;
    const c1 = airtable.createRecord('src_b', 'children', { label: 'Hijo Origen', parent: p1.id }).row;
    airtable.addComment('src_b', 'children', c1.id as number, 'tester', 'Nota origen');

    const { snapshot } = exportBaseSnapshot(
      { airtable },
      { baseId: 'src_b', includeComments: true },
    );

    // Base destino ya tiene 2 filas previas -> al hacer merge, el padre importado recibirá ID=3 (distinto de ID=1)
    airtable.createBase('dst_merge', 'Destino Merge');
    airtable.createTable({
      baseId: 'dst_merge',
      slug: 'parents',
      fields: [{ name: 'title', type: 'text', required: true }],
    });
    airtable.createRecord('dst_merge', 'parents', { title: 'Preexistente 1' });
    airtable.createRecord('dst_merge', 'parents', { title: 'Preexistente 2' });

    const mergeRes = importBaseSnapshot(
      { airtable },
      { snapshot, targetBaseId: 'dst_merge', mode: 'merge', includeComments: true },
    );
    expect(mergeRes.tablesMerged).toBe(1);
    expect(mergeRes.tablesCreated).toBe(1);

    const dstChildren = airtable.readRecords('dst_merge', 'children', { expandLinks: true }).rows;
    expect(dstChildren).toHaveLength(1);
    expect(String(dstChildren[0].parent)).toBe('3');
    expect((dstChildren[0].parent_expanded as { title: string }).title).toBe('Padre Origen');
    expect(airtable.listComments('dst_merge', 'children', dstChildren[0].id as number)[0].body).toBe('Nota origen');

    // Replace sobre "default": crea tabla previa, luego reemplaza con snapshot limpio
    airtable.createTable({
      slug: 'legacy_default',
      fields: [{ name: 'old_col', type: 'text' }],
    });
    const replaceDefault = importBaseSnapshot(
      { airtable },
      { snapshot, targetBaseId: 'default', mode: 'replace' },
    );
    expect(replaceDefault.tablesCreated).toBe(2);
    expect(airtable.listTables('default').some((t) => t.slug === 'legacy_default')).toBe(false);
    expect(airtable.readRecords('default', 'children', { expandLinks: true }).total).toBe(1);

    // Atomicidad: snapshot con tabla adicional cuya fila viola required=true debe hacer rollback total
    const brokenSnapshot = parseBaseSnapshot({
      ...snapshot,
      tables: [
        ...snapshot.tables,
        {
          slug: 'strict_tbl',
          name: 'Strict',
          primaryField: 'code',
          fields: [{ name: 'code', type: 'text', required: true }],
        },
      ],
      data: {
        ...snapshot.data,
        strict_tbl: [{ id: 1 }], // falta "code" obligatorio
      },
    });

    expect(() =>
      importBaseSnapshot({ airtable }, { snapshot: brokenSnapshot, targetBaseId: 'atomic_fail', mode: 'create_new' }),
    ).toThrow(/obligatorio|requerido|required/i);
    expect(airtable.getBase('atomic_fail')).toBeNull();
  });

  it('aplica RBAC estricto en at_export_base y at_import_base', async () => {
    const { airtable, authStore, rootToken, connectClient } = await setupMcpServer();
    airtable.createBase('rbac_base', 'RBAC Base');
    airtable.createTable({
      baseId: 'rbac_base',
      slug: 'public_tbl',
      fields: [{ name: 'title', type: 'text' }],
    });
    airtable.createTable({
      baseId: 'rbac_base',
      slug: 'secret_tbl',
      fields: [{ name: 'secret', type: 'text' }],
    });

    const readOnlyUser = authStore.createUser({
      name: 'reader_only',
      role: 'read_only',
    });
    const scopedTablesUser = authStore.createUser({
      name: 'scoped_reader',
      role: 'custom',
      permissions: {
        allowedBases: ['rbac_base'],
        allowedTables: [],
        tableRules: [{ table: 'public_tbl', actions: ['read'] }],
        actions: ['read'],
      },
    });

    const readerClient = await connectClient(readOnlyUser.token, 'reader');
    const scopedClient = await connectClient(scopedTablesUser.token, 'scoped');
    const adminClient = await connectClient(rootToken, 'admin');

    // read_only puede exportar sin automatizaciones pero NO puede importar
    const okReadExport = await readerClient.callTool({
      name: 'at_export_base',
      arguments: { baseId: 'rbac_base', includeAutomations: false },
    });
    expect(okReadExport.isError).toBeFalsy();

    // read_only NO tiene permiso "automations" para includeAutomations=true
    const deniedAutoExport = await readerClient.callTool({
      name: 'at_export_base',
      arguments: { baseId: 'rbac_base', includeAutomations: true },
    });
    expect(deniedAutoExport.isError).toBe(true);

    // scoped_reader solo ve public_tbl -> exportar base completa (incluye secret_tbl) falla
    const deniedScopedFullExport = await scopedClient.callTool({
      name: 'at_export_base',
      arguments: { baseId: 'rbac_base', includeAutomations: false },
    });
    expect(deniedScopedFullExport.isError).toBe(true);

    // scoped_reader sí puede exportar filtrando tables=["public_tbl"]
    const okScopedPartialExport = await scopedClient.callTool({
      name: 'at_export_base',
      arguments: { baseId: 'rbac_base', tables: ['public_tbl'], includeAutomations: false },
    });
    expect(okScopedPartialExport.isError).toBeFalsy();

    // reader_only NO puede importar
    const fullExport = await adminClient.callTool({
      name: 'at_export_base',
      arguments: { baseId: 'rbac_base' },
    });
    const deniedImport = await readerClient.callTool({
      name: 'at_import_base',
      arguments: {
        snapshot: (fullExport.structuredContent as { snapshot: Record<string, unknown> }).snapshot,
        targetBaseId: 'rbac_clone',
      },
    });
    expect(deniedImport.isError).toBe(true);
  });
});
