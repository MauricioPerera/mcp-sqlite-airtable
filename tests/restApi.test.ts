import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { startHttpServer } from '../src/mcp/httpServer.js';

describe('API REST Headless + SSE (/api/v1) con RBAC', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('soporta OpenAPI, CRUD Airtable/SQLite, filtros/orden/vistas/export/comentarios, RBAC por usuario y SSE filtrado', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (ev) => hub.publishDbEvent(ev, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub);
    const httpHandle = await startHttpServer({
      store,
      hub,
      airtable,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'root-rest-secret',
    });
    cleanups.push(async () => {
      await httpHandle.close();
      airtable.dispose();
      store.close();
    });

    const apiFetch = async (
      path: string,
      options: {
        method?: string;
        token?: string;
        body?: unknown;
      } = {},
    ) => {
      const headers: Record<string, string> = {};
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      return fetch(`${httpHandle.url}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    };

    // Sembrar estructura con MCP admin (incluye usuario read_only solo sobre crm.posts y public_feed)
    const mcpClient = new Client(
      { name: 'seed-admin', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl), {
        requestInit: { headers: { Authorization: 'Bearer root-rest-secret' } },
      }),
    );
    cleanups.push(() => mcpClient.close().catch(() => {}));

    await mcpClient.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'public_feed',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'headline', type: 'TEXT', notNull: true },
        ],
      },
    });
    await mcpClient.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'internal_audit',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'note', type: 'TEXT', notNull: true },
        ],
      },
    });

    await mcpClient.callTool({ name: 'at_create_base', arguments: { id: 'cms', name: 'CMS Headless' } });
    await mcpClient.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'cms',
        slug: 'authors',
        fields: [{ name: 'name', type: 'text', required: true }],
      },
    });
    await mcpClient.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'cms',
        slug: 'posts',
        fields: [
          { name: 'slug', type: 'text', required: true, unique: true },
          { name: 'title', type: 'text', required: true },
          { name: 'views', type: 'number', defaultValue: 0 },
          { name: 'published', type: 'checkbox', defaultValue: false },
          { name: 'author', type: 'link', options: { targetTable: 'authors' } },
          { name: 'author_name', type: 'lookup', options: { linkField: 'author', targetField: 'name' } },
        ],
      },
    });
    const viewRes = await mcpClient.callTool({
      name: 'at_create_view',
      arguments: {
        baseId: 'cms',
        table: 'posts',
        name: 'Publicados',
        type: 'grid',
        filters: [{ column: 'published', operator: 'eq', value: true }],
        sorts: [{ column: 'views', direction: 'desc' }],
      },
    });
    const publishedViewId = (viewRes.structuredContent as { view: { id: string } }).view.id;

    const webUserRes = await mcpClient.callTool({
      name: 'auth_create_user',
      arguments: {
        name: 'headless-web-reader',
        role: 'read_only',
        permissions: {
          allowedBases: ['default', 'cms'],
          allowedTables: ['cms.posts', 'public_feed'],
        },
      },
    });
    const webToken = (webUserRes.structuredContent as { token: string }).token;

    // 1. Sin token -> 401; OpenAPI y /me con token -> 200
    expect((await apiFetch('/api/v1/openapi.json')).status).toBe(401);

    const specRes = await apiFetch('/api/v1/openapi.json', { token: webToken });
    expect(specRes.status).toBe(200);
    const specJson = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(specJson.openapi).toBe('3.1.0');
    expect(specJson.paths['/bases/{baseId}/tables/{table}/records']).toBeDefined();

    const meRes = await apiFetch('/api/v1/me', { token: webToken });
    const meJson = (await meRes.json()) as { principal: { name: string; role: string } };
    expect(meJson.principal.name).toBe('headless-web-reader');

    // 2. CRUD REST Airtable como admin raíz
    const authorRes = await apiFetch('/api/v1/bases/cms/tables/authors/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { name: 'Grace Hopper' },
    });
    expect(authorRes.status).toBe(201);
    const authorId = ((await authorRes.json()) as { row: { id: number } }).row.id;

    const post1Res = await apiFetch('/api/v1/bases/cms/tables/posts/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { slug: 'mcp-2026', title: 'MCP en Cloudflare', views: 100, published: true, author: authorId },
    });
    expect(post1Res.status).toBe(201);
    const post1Id = ((await post1Res.json()) as { row: { id: number } }).row.id;

    const post2Res = await apiFetch('/api/v1/bases/cms/tables/posts/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { slug: 'borrador', title: 'Borrador Interno', views: 5, published: false, author: authorId },
    });
    expect(post2Res.status).toBe(201);

    const patchPostRes = await apiFetch(`/api/v1/bases/cms/tables/posts/records/${post1Id}`, {
      method: 'PATCH',
      token: 'root-rest-secret',
      body: { views: 250 },
    });
    expect(patchPostRes.status).toBe(200);

    const upsertRes = await apiFetch('/api/v1/bases/cms/tables/posts/upsert', {
      method: 'POST',
      token: 'root-rest-secret',
      body: {
        matchFields: ['slug'],
        data: { slug: 'mcp-2026', title: 'MCP en Cloudflare Edge', views: 300, published: true, author: authorId },
      },
    });
    expect(upsertRes.status).toBe(200);
    expect(((await upsertRes.json()) as { action: string }).action).toBe('updated');

    await apiFetch(`/api/v1/bases/cms/tables/posts/records/${post1Id}/comments`, {
      method: 'POST',
      token: 'root-rest-secret',
      body: { body: 'Listo para publicar' },
    });

    // 3. Cliente web headless (read_only sobre cms.posts) consulta records con filter/sort/fields/views/search/export
    const listPostsRes = await apiFetch(
      '/api/v1/bases/cms/tables/posts/records?filter=published:eq:true&sort=-views&fields=id,slug,title,views,author_name',
      { token: webToken },
    );
    expect(listPostsRes.status).toBe(200);
    const listPosts = (await listPostsRes.json()) as {
      total: number;
      rows: Array<{ slug: string; views: number; author_name: string }>;
    };
    expect(listPosts.total).toBe(1);
    expect(listPosts.rows[0].slug).toBe('mcp-2026');
    expect(listPosts.rows[0].author_name).toBe('Grace Hopper');

    const viewDataRes = await apiFetch(`/api/v1/views/${publishedViewId}/records`, {
      token: webToken,
    });
    expect(viewDataRes.status).toBe(200);
    expect(((await viewDataRes.json()) as { total: number }).total).toBe(1);

    const searchRes = await apiFetch('/api/v1/bases/cms/search?q=Edge', { token: webToken });
    expect(searchRes.status).toBe(200);
    expect(((await searchRes.json()) as { matches: unknown[] }).matches).toHaveLength(1);

    const csvRes = await apiFetch('/api/v1/bases/cms/tables/posts/export?format=csv', {
      token: webToken,
    });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    expect(await csvRes.text()).toContain('mcp-2026');

    const commentsRes = await apiFetch(
      `/api/v1/bases/cms/tables/posts/records/${post1Id}/comments`,
      { token: webToken },
    );
    expect(commentsRes.status).toBe(200);
    expect(((await commentsRes.json()) as { comments: unknown[] }).comments).toHaveLength(1);

    // RBAC en REST: webToken NO puede leer cms.authors ni escribir en cms.posts
    expect((await apiFetch('/api/v1/bases/cms/tables/authors/records', { token: webToken })).status).toBe(403);
    expect(
      (
        await apiFetch('/api/v1/bases/cms/tables/posts/records', {
          method: 'POST',
          token: webToken,
          body: { slug: 'hack', title: 'No autorizado' },
        })
      ).status,
    ).toBe(403);

    // 4. CRUD REST en tabla SQLite cruda (/api/v1/tables/:table/records)
    const rawCreate = await apiFetch('/api/v1/tables/public_feed/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { headline: 'Noticia 1' },
    });
    expect(rawCreate.status).toBe(201);
    const feedId = ((await rawCreate.json()) as { row: { id: number } }).row.id;

    expect((await apiFetch('/api/v1/tables/public_feed/records', { token: webToken })).status).toBe(200);
    expect((await apiFetch('/api/v1/tables/internal_audit/records', { token: webToken })).status).toBe(403);

    const rawPatch = await apiFetch(`/api/v1/tables/public_feed/records/${feedId}`, {
      method: 'PATCH',
      token: 'root-rest-secret',
      body: { headline: 'Noticia 1 Editada' },
    });
    expect(rawPatch.status).toBe(200);

    const rawDel = await apiFetch(`/api/v1/tables/public_feed/records/${feedId}`, {
      method: 'DELETE',
      token: 'root-rest-secret',
    });
    expect(rawDel.status).toBe(200);

    // 5. SSE REST (/api/v1/events/stream) solo entrega eventos de tablas autorizadas para webToken
    const sseRes = await apiFetch('/api/v1/events/stream?table=*&heartbeatMs=0', {
      token: webToken,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';

    // Emitir evento en internal_audit (oculto) y en public_feed (visible)
    await apiFetch('/api/v1/tables/internal_audit/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { note: 'secreto-interno' },
    });
    await apiFetch('/api/v1/tables/public_feed/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { headline: 'Evento Visible SSE' },
    });

    for (let i = 0; i < 6; i++) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (sseText.includes('Evento Visible SSE')) break;
    }
    await reader.cancel();

    expect(sseText).toContain('event: active');
    expect(sseText).toContain('Evento Visible SSE');
    expect(sseText).not.toContain('secreto-interno');

    // 6. Regresiones EGM v2: filtro malformado (400), data:null (400), OpenAPI con X-API-Base-Path, cursor /events sin fuga cross-table
    const badFilter = await apiFetch('/api/v1/tables/public_feed/records?filter=headline:in:[bad', {
      token: 'root-rest-secret',
    });
    expect(badFilter.status).toBe(400);

    const nullData = await apiFetch('/api/v1/tables/public_feed/records', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { data: null },
    });
    expect(nullData.status).toBe(400);

    const emptyCursorRes = await apiFetch('/api/v1/events?table=*', {
      token: webToken,
    });
    const emptyCursorJson = (await emptyCursorRes.json()) as {
      cursor: string;
      occurrences: unknown[];
    };
    expect(emptyCursorRes.status).toBe(200);
    // webToken solo ve public_feed; su cursor coincide con el último evento visible y no filtra secretos posteriores
    expect(emptyCursorJson.occurrences.length).toBeGreaterThanOrEqual(1);

    // 7. REST /export con viewId de otra tabla no permite evadir RBAC de expandLinks
    await airtable.createTable({
      baseId: 'cms',
      slug: 'other_plain',
      fields: [{ name: 'label', type: 'text' }],
    });
    const crossExport = await apiFetch(
      `/api/v1/bases/cms/tables/other_plain/export?viewId=${publishedViewId}&expandLinks=true`,
      { token: 'root-rest-secret' },
    );
    expect(crossExport.status).toBe(400);

    // 8. Exportación e Importación completa de base vía REST (/api/v1/bases/:baseId/export y /import)
    const openApiWithSnap = (await (
      await apiFetch('/api/v1/openapi.json', { token: 'root-rest-secret' })
    ).json()) as {
      paths: Record<string, unknown>;
    };
    expect(openApiWithSnap.paths['/bases/{baseId}/export']).toBeDefined();
    expect(openApiWithSnap.paths['/bases/{baseId}/import']).toBeDefined();

    const baseExportRes = await apiFetch('/api/v1/bases/cms/export?includeComments=true&includeAutomations=false', {
      token: 'root-rest-secret',
    });
    expect(baseExportRes.status).toBe(200);
    const exportedBundle = (await baseExportRes.json()) as {
      snapshot: Record<string, unknown>;
      summary: { baseId: string; tableCount: number };
    };
    expect(exportedBundle.summary.baseId).toBe('cms');
    expect(exportedBundle.summary.tableCount).toBeGreaterThanOrEqual(2);

    // webToken read-only NO puede importar
    const forbiddenImport = await apiFetch('/api/v1/bases/cms_rest_clone/import', {
      method: 'POST',
      token: webToken,
      body: { snapshot: exportedBundle.snapshot },
    });
    expect(forbiddenImport.status).toBe(403);

    // Admin ejecuta dryRun y luego importación real en cms_rest_clone
    const dryImportRes = await apiFetch('/api/v1/bases/cms_rest_clone/import', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { snapshot: exportedBundle.snapshot, dryRun: true },
    });
    expect(dryImportRes.status).toBe(200);
    expect(((await dryImportRes.json()) as { dryRun: boolean }).dryRun).toBe(true);
    expect(airtable.getBase('cms_rest_clone')).toBeNull();

    const realImportRes = await apiFetch('/api/v1/bases/cms_rest_clone/import', {
      method: 'POST',
      token: 'root-rest-secret',
      body: { snapshot: exportedBundle.snapshot, targetBaseName: 'CMS Clon REST' },
    });
    expect(realImportRes.status).toBe(201);
    const realImportJson = (await realImportRes.json()) as { createdBase: boolean; baseId: string };
    expect(realImportJson.createdBase).toBe(true);
    expect(realImportJson.baseId).toBe('cms_rest_clone');
  });
});
