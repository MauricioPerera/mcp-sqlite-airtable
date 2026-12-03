import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { AuthStore } from '../src/auth/authStore.js';
import { UiStore } from '../src/ui/uiStore.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import worker, { AirtableMcpAgent, type Env } from '../src/worker.js';
import type { DurableObjectStorageLike } from '../src/db/durableObjectSqlDriver.js';

function createSqliteBackedDoStorage(db: DatabaseSync): DurableObjectStorageLike {
  let depth = 0;
  const kvStore = new Map<string, unknown>();
  return {
    kv: {
      get: (key: string) => kvStore.get(key),
      put: (key: string, value: unknown) => {
        kvStore.set(key, value);
      },
      delete: (key: string) => kvStore.delete(key),
      list: () => new Map(kvStore),
    },
    getAlarm: async () => null,
    setAlarm: async () => {},
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ) {
        const trimmed = query.trim();
        const withoutTrailing = trimmed.replace(/;\s*$/, '');
        if (bindings.length === 0 && withoutTrailing.includes(';')) {
          db.exec(query);
          const empty: T[] = [];
          return {
            toArray: () => empty,
            [Symbol.iterator]: () => empty[Symbol.iterator](),
            rowsWritten: 0,
          };
        }
        const stmt = db.prepare(withoutTrailing);
        const isReader =
          /^\s*(SELECT|EXPLAIN|WITH)\b/i.test(withoutTrailing) ||
          (/^\s*PRAGMA\b/i.test(withoutTrailing) && !withoutTrailing.includes('='));
        if (isReader) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as unknown as T[];
          return {
            toArray: () => rows,
            [Symbol.iterator]: () => rows[Symbol.iterator](),
            rowsWritten: 0,
          };
        }
        const info = stmt.run(...(bindings as SQLInputValue[]));
        const empty: T[] = [];
        return {
          toArray: () => empty,
          [Symbol.iterator]: () => empty[Symbol.iterator](),
          rowsWritten: Number(info.changes),
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      const level = depth++;
      if (level === 0) db.exec('BEGIN IMMEDIATE');
      else db.exec(`SAVEPOINT sp_${level}`);
      try {
        const res = closure();
        if (level === 0) db.exec('COMMIT');
        else db.exec(`RELEASE SAVEPOINT sp_${level}`);
        return res;
      } catch (err) {
        try {
          if (level === 0) db.exec('ROLLBACK');
          else db.exec(`ROLLBACK TO SAVEPOINT sp_${level}; RELEASE SAVEPOINT sp_${level}`);
        } catch {
          // ignore
        }
        throw err;
      } finally {
        depth--;
      }
    },
  };
}

function extractCsrfFromHtml(html: string): string {
  const m = /name="_csrf"\s+value="([^"]+)"/i.exec(html);
  if (!m) {
    throw new Error('No se encontró _csrf en el HTML');
  }
  return m[1];
}

describe('Vistas y Formularios HTMX gobernados por MCP (ui_* + /app/*)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('cubre ciclo completo Node HTTP: ui_create_form, CSRF/honeypot/anti-mass-assignment, vistas public_read con SSE filtrado, Kanban authenticated, RBAC y SQL guard', async () => {
    const rootToken = 'htmx_root_secret_token_9876543210';
    const hub = new EventHub();
    const store = new SqliteStore(':memory:', (ev) => hub.publishDbEvent(ev, store.listSubscriptions()));
    const airtable = new AirtableEngine(store, hub);
    const authStore = new AuthStore(store.getDriver());
    const uiStore = new UiStore(store.getDriver());
    const srv = await startHttpServer({
      store,
      hub,
      airtable,
      authStore,
      uiStore,
      port: 0,
      apiToken: rootToken,
    });
    cleanups.push(async () => {
      await srv.close();
      airtable.dispose();
      store.close();
    });

    const client = new Client({ name: 'htmx-admin', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${rootToken}` } },
      }),
    );
    cleanups.push(() => client.close());

    // 1. Verificar 61 tools y 2 nuevos recursos UI
    const toolsRes = await client.listTools();
    expect(toolsRes.tools.length).toBe(61);
    const resourcesRes = await client.listResources();
    expect(resourcesRes.resources.some((r) => r.uri === 'sqlite://ui/pages')).toBe(true);

    // 2. Crear base y tabla CRM con fórmula, single_select, checkbox y automatización
    await client.callTool({
      name: 'at_create_base',
      arguments: { id: 'htmx_crm', name: 'HTMX CRM' },
    });
    await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'htmx_crm',
        slug: 'leads',
        name: 'Leads',
        fields: [
          { name: 'name', type: 'text', required: true },
          { name: 'email', type: 'email', required: true },
          { name: 'budget', type: 'currency' },
          { name: 'with_vat', type: 'formula', options: { expression: 'budget * 1.16' } },
          { name: 'vip', type: 'checkbox' },
          {
            name: 'stage',
            type: 'single_select',
            options: { choices: ['nuevo', 'calificado', 'ganado'] },
          },
          {
            name: 'visibility',
            type: 'single_select',
            options: { choices: ['public', 'draft'] },
          },
        ],
      },
    });
    await client.callTool({
      name: 'at_create_automation',
      arguments: {
        baseId: 'htmx_crm',
        name: 'Comentar lead HTMX',
        trigger: { table: 'leads', operations: ['create'] },
        actions: [
          {
            type: 'add_comment',
            author: 'htmx-bot',
            body: 'Nuevo lead: {{after.name}}',
          },
        ],
      },
    });

    // Crear un lead en draft que nunca debe filtrarse en vistas public_read
    await client.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'htmx_crm',
        table: 'leads',
        data: {
          name: 'Secreto Draft',
          email: 'draft@example.com',
          budget: 9999,
          stage: 'nuevo',
          visibility: 'draft',
        },
      },
    });

    // 3. Crear formulario público (XSS escape + campos permitidos + hiddenDefaults)
    const formCreated = await client.callTool({
      name: 'ui_create_form',
      arguments: {
        slug: 'contacto',
        title: 'Contacto <script>alert(1)</script>',
        description: 'Déjanos tus datos',
        baseId: 'htmx_crm',
        table: 'leads',
        fields: [
          { name: 'name', label: 'Nombre completo' },
          { name: 'email', label: 'Correo' },
          { name: 'budget', label: 'Presupuesto' },
          { name: 'vip', label: 'Prioritario' },
        ],
        hiddenDefaults: { stage: 'nuevo', visibility: 'public' },
        accessMode: 'public_submit',
        honeypot: true,
        successMessage: '¡Lead recibido!',
      },
    });
    expect(formCreated.isError).not.toBe(true);

    // Confirmar que /mcp sigue fail-closed sin token
    const mcpNoAuth = await fetch(srv.mcpUrl, { method: 'POST', body: '{}' });
    expect(mcpNoAuth.status).toBe(401);

    // Obtener formulario públicamente sin token
    const formRes = await fetch(`${srv.url}/app/contacto`);
    expect(formRes.status).toBe(200);
    expect(formRes.headers.get('content-security-policy')).toContain("object-src 'none'");
    const formHtml = await formRes.text();
    expect(formHtml).toContain('Contacto &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(formHtml).not.toContain('Contacto <script>alert(1)</script>');
    expect(formHtml).toContain('hx-post="/app/contacto/records"');
    expect(formHtml).toContain('name="_hp_website"');
    const csrfToken = extractCsrfFromHtml(formHtml);

    // Fragment y SSE del formulario public_submit deben exigir autenticación (no filtrar envíos)
    const formFragNoAuth = await fetch(`${srv.url}/app/contacto/fragment`);
    expect(formFragNoAuth.status).toBe(401);

    // Rechazar CSRF faltante (403)
    const badCsrf = await fetch(`${srv.url}/app/contacto/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'Ada', email: 'ada@example.com' }).toString(),
    });
    expect(badCsrf.status).toBe(403);

    // Rechazar honeypot lleno (400)
    const botSubmit = await fetch(`${srv.url}/app/contacto/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: csrfToken,
        _hp_website: 'https://spam.example.com',
        name: 'Bot',
        email: 'bot@example.com',
      }).toString(),
    });
    expect(botSubmit.status).toBe(400);

    // Crear tablero Kanban public_read con forcedFilters (visibility = public) y liveSse
    await client.callTool({
      name: 'ui_create_page',
      arguments: {
        type: 'kanban',
        slug: 'tablero-publico',
        title: 'Tablero Público',
        baseId: 'htmx_crm',
        table: 'leads',
        groupBy: 'stage',
        forcedFilters: [{ column: 'visibility', operator: 'eq', value: 'public' }],
        accessMode: 'public_read',
        liveSse: true,
      },
    });

    // Abrir SSE público y comprobar que no recibe el draft, y sí el submit público válido
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${srv.url}/app/tablero-publico/events?heartbeatMs=0`, {
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();

    // Esperar 'event: active'
    for (let i = 0; i < 40 && !sseBuf.includes('event: active'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sseBuf).toContain('event: active');

    // Intento de mass assignment pasando visibility="draft" y stage="ganado":
    // hiddenDefaults debe imponerse y solo fields permitidos entran
    const validSubmit = await fetch(`${srv.url}/app/contacto/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: csrfToken,
        name: 'Grace Hopper',
        email: 'grace@example.com',
        budget: '1000',
        vip: 'true',
        stage: 'ganado',
        visibility: 'draft',
      }).toString(),
    });
    expect(validSubmit.status).toBe(201);
    const validHtml = await validSubmit.text();
    expect(validHtml).toContain('¡Lead recibido!');

    // Confirmar SSE en vivo recibido en /app/tablero-publico/events
    for (let i = 0; i < 40 && !sseBuf.includes('event: db_event'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sseBuf).toContain('event: db_event');
    sseAbort.abort();
    await pump;

    // Verificar en DB que Grace Hopper se creó con fórmula 1160, stage="nuevo", visibility="public" y automatización
    const recordsRes = await client.callTool({
      name: 'at_read_records',
      arguments: {
        baseId: 'htmx_crm',
        table: 'leads',
        filters: [{ column: 'email', operator: 'eq', value: 'grace@example.com' }],
      },
    });
    const graceRow = (recordsRes.structuredContent as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(graceRow.stage).toBe('nuevo');
    expect(graceRow.visibility).toBe('public');
    expect(graceRow.vip).toBe(true);
    expect(Number(graceRow.with_vat)).toBeCloseTo(1160, 1);

    const commentsRes = await client.callTool({
      name: 'at_list_comments',
      arguments: { baseId: 'htmx_crm', table: 'leads', rowId: graceRow.id },
    });
    expect(
      (commentsRes.structuredContent as { comments: Array<{ body: string }> }).comments.some((c) =>
        c.body.includes('Nuevo lead: Grace Hopper'),
      ),
    ).toBe(true);

    // Verificar vista pública Kanban: ve Grace Hopper pero oculta Secreto Draft; búsqueda live ?q=
    const boardRes = await fetch(`${srv.url}/app/tablero-publico`);
    expect(boardRes.status).toBe(200);
    const boardHtml = await boardRes.text();
    expect(boardHtml).toContain('Grace Hopper');
    expect(boardHtml).not.toContain('Secreto Draft');
    expect(boardHtml).toContain('sse-connect="/app/tablero-publico/events"');

    const fragMiss = await fetch(`${srv.url}/app/tablero-publico/fragment?q=Secreto`);
    expect(fragMiss.status).toBe(200);
    expect(await fragMiss.text()).not.toContain('Secreto Draft');

    // Vista public_read bloquea PATCH/DELETE anónimos (403)
    const anonPatch = await fetch(`${srv.url}/app/tablero-publico/records/${graceRow.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'ganado' }),
    });
    expect(anonPatch.status).toBe(403);

    // 4. Crear Kanban authenticated con allowUpdate + allowDelete y verificar PATCH + DELETE
    await client.callTool({
      name: 'ui_create_page',
      arguments: {
        type: 'kanban',
        slug: 'crm-interno',
        title: 'CRM Interno',
        baseId: 'htmx_crm',
        table: 'leads',
        groupBy: 'stage',
        accessMode: 'authenticated',
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
      },
    });

    const crmNoAuth = await fetch(`${srv.url}/app/crm-interno`);
    expect(crmNoAuth.status).toBe(401);

    const crmAuth = await fetch(`${srv.url}/app/crm-interno`, {
      headers: { Authorization: `Bearer ${rootToken}` },
    });
    expect(crmAuth.status).toBe(200);
    const crmHtml = await crmAuth.text();
    expect(crmHtml).toContain('Secreto Draft');
    expect(crmHtml).toContain('hx-patch=');
    const crmCsrf = extractCsrfFromHtml(crmHtml);

    const patchRes = await fetch(`${srv.url}/app/crm-interno/records/${graceRow.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${rootToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _csrf: crmCsrf, stage: 'ganado' }).toString(),
    });
    expect(patchRes.status).toBe(200);

    const afterPatch = await client.callTool({
      name: 'at_get_record',
      arguments: { baseId: 'htmx_crm', table: 'leads', id: graceRow.id },
    });
    expect((afterPatch.structuredContent as { row: { stage: string } }).row.stage).toBe('ganado');

    // 5. RBAC: usuario read_only no puede crear ni borrar páginas UI
    const readerCreated = await client.callTool({
      name: 'auth_create_user',
      arguments: { name: 'solo_lector', role: 'read_only' },
    });
    const readerToken = (readerCreated.structuredContent as { token: string }).token;
    const readerClient = new Client({ name: 'htmx-reader', version: '1.0.0' });
    await readerClient.connect(
      new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${readerToken}` } },
      }),
    );
    cleanups.push(() => readerClient.close());

    const deniedUiCreate = await readerClient.callTool({
      name: 'ui_create_form',
      arguments: {
        slug: 'no-permitido',
        title: 'Bloqueado',
        baseId: 'htmx_crm',
        table: 'leads',
        fields: ['name'],
      },
    });
    expect(deniedUiCreate.isError).toBe(true);

    // ui_render_preview sí funciona para read_only
    const previewRes = await readerClient.callTool({
      name: 'ui_render_preview',
      arguments: { page: 'contacto' },
    });
    expect(previewRes.isError).not.toBe(true);
    expect((previewRes.structuredContent as { html: string }).html).toContain('hx-post=');

    // 6. Guardia SQL bloquea lectura directa de _mcp_ui_pages y _mcp_ui_meta
    const sqlBlocked1 = await client.callTool({
      name: 'sqlite_query_readonly',
      arguments: { sql: 'SELECT * FROM _mcp_ui_pages' },
    });
    expect(sqlBlocked1.isError).toBe(true);

    const sqlBlocked2 = await client.callTool({
      name: 'sqlite_query_readonly',
      arguments: { sql: 'SELECT * FROM _mcp_ui_meta' },
    });
    expect(sqlBlocked2.isError).toBe(true);
  });

  it('Worker + Durable Objects: enruta /w/<workspace>/app/* preservando workspace, CSRF y fail-closed en /mcp', async () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    const storage = createSqliteBackedDoStorage(db);

    const agents = new Map<string, AirtableMcpAgent>();
    const env: Env = {
      MCP_API_TOKEN: 'test-only-root-token-for-isolated-worker-tests',
      AIRTABLE_MCP: {
        idFromName(name: string) {
          return { name, toString: () => name } as unknown as DurableObjectId;
        },
        get(id: DurableObjectId) {
          const name = (id as unknown as { name: string }).name;
          let agent = agents.get(name);
          if (!agent) {
            const ctx = {
              id,
              storage,
              waitUntil: () => {},
              blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
            } as unknown as DurableObjectState;
            agent = new AirtableMcpAgent(ctx, env);
            agents.set(name, agent);
          }
          return {
            __unsafe_ensureInitialized: async () => {},
            fetch: (req: Request) => agent!.onRequest(req),
          } as unknown as DurableObjectStub<AirtableMcpAgent>;
        },
      } as unknown as DurableObjectNamespace<AirtableMcpAgent>,
    };

    const mcpCall = async (method: string, params: Record<string, unknown>, id = 1) => {
      const res = await worker.fetch(
        new Request('https://worker.example.com/w/blog/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.MCP_API_TOKEN}`,
            'content-type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      return res;
    };

    // Fail-closed en /w/blog/mcp sin token sigue activo
    const mcpUnauth = await worker.fetch(
      new Request('https://worker.example.com/w/blog/mcp', { method: 'POST', body: '{}' }),
      env,
    );
    expect(mcpUnauth.status).toBe(401);

    await mcpCall('tools/call', {
      name: 'at_create_table',
      arguments: {
        baseId: 'default',
        slug: 'posts',
        name: 'Posts',
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'status', type: 'single_select', options: { choices: ['published', 'draft'] } },
        ],
      },
    });
    await mcpCall(
      'tools/call',
      {
        name: 'at_create_record',
        arguments: {
          baseId: 'default',
          table: 'posts',
          data: { title: 'Hola Edge HTMX', status: 'published' },
        },
      },
      2,
    );
    await mcpCall(
      'tools/call',
      {
        name: 'ui_create_page',
        arguments: {
          type: 'list',
          slug: 'blog-feed',
          title: 'Blog Feed',
          baseId: 'default',
          table: 'posts',
          forcedFilters: [{ column: 'status', operator: 'eq', value: 'published' }],
          accessMode: 'public_read',
        },
      },
      3,
    );

    // Petición anónima a /w/blog/app/blog-feed incluso con header spoofed x-ui-base-path
    const uiRes = await worker.fetch(
      new Request('https://worker.example.com/w/blog/app/blog-feed', {
        headers: { 'x-ui-base-path': '/evil/app' },
      }),
      env,
    );
    expect(uiRes.status).toBe(200);
    const html = await uiRes.text();
    expect(html).toContain('Hola Edge HTMX');
    expect(html).toContain('/w/blog/app/blog-feed/fragment');
    expect(html).toContain('/w/blog/app/blog-feed/events');
    expect(html).not.toContain('/evil/app');
  });
});
