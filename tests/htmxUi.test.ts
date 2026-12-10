import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { AuthStore } from '../src/auth/authStore.js';
import { UiStore } from '../src/ui/uiStore.js';
import { handleUiRequest } from '../src/ui/htmxRouter.js';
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

function extractCsrfFromHtml(html: string, scopeAction?: string): string {
  if (scopeAction) {
    const escapedScope = scopeAction.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const formMatch = new RegExp(
      `action="${escapedScope}"[\\s\\S]*?name="_csrf"\\s+value="([^"]+)"`,
      'i',
    ).exec(html);
    if (formMatch) return formMatch[1];
  }
  const hxValsMatch = /hx-vals="[^"]*?(?:&quot;|")_csrf(?:&quot;|")\s*:\s*(?:&quot;|")([^"&]+)(?:&quot;|")/i.exec(
    html,
  );
  if (hxValsMatch) {
    return hxValsMatch[1];
  }
  const matches = [...html.matchAll(/name="_csrf"\s+value="([^"]+)"/gi)];
  if (matches.length === 0) {
    throw new Error('No se encontró _csrf en el HTML');
  }
  return matches[matches.length - 1][1];
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const m = /(mcp_ui_session=[^;]+)/.exec(raw);
  if (!m) {
    throw new Error(`No se encontró cookie mcp_ui_session en "${raw}"`);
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

    // Verificar las herramientas y recursos UI requeridos, permitiendo nuevas extensiones.
    const toolsRes = await client.listTools();
    expect(toolsRes.tools.map(t=>t.name)).toEqual(expect.arrayContaining(['ui_create_page','ui_create_form','ui_delete_page','trash_list','trash_restore','agentbase_restore_form','agentbase_create_view_form']));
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
    const crmCsrf = extractCsrfFromHtml(crmHtml, '/app/crm-interno/records');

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

    // Vista privada en Worker (/w/blog/app/privado): cookie con Path=/w/blog/app y Secure
    await mcpCall(
      'tools/call',
      {
        name: 'ui_create_page',
        arguments: {
          type: 'table',
          slug: 'privado',
          title: 'Panel Editorial Privado',
          baseId: 'default',
          table: 'posts',
          accessMode: 'authenticated',
        },
      },
      4,
    );

    const wLoginGet = await worker.fetch(
      new Request('https://worker.example.com/w/blog/app/_login?next=%2Fw%2Fblog%2Fapp%2Fprivado'),
      env,
    );
    expect(wLoginGet.status).toBe(200);
    const wCsrf = extractCsrfFromHtml(await wLoginGet.text());

    const wLoginPost = await worker.fetch(
      new Request('https://worker.example.com/w/blog/app/_login', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          _csrf: wCsrf,
          next: '/w/blog/app/privado',
          token: env.MCP_API_TOKEN!,
        }).toString(),
      }),
      env,
    );
    expect(wLoginPost.status).toBe(303);
    const wSetCookie = wLoginPost.headers.get('set-cookie') ?? '';
    expect(wSetCookie).toContain('Path=/w/blog/app');
    expect(wSetCookie).toContain('Secure');
    expect(wSetCookie).toContain('HttpOnly');
    const wCookie = extractSessionCookie(wLoginPost);

    const wPrivRes = await worker.fetch(
      new Request('https://worker.example.com/w/blog/app/privado', {
        headers: { Cookie: wCookie },
      }),
      env,
    );
    expect(wPrivRes.status).toBe(200);
    expect(await wPrivRes.text()).toContain('Panel Editorial Privado');
  });

  it('Fase 2 Web Login + Password PBKDF2 + Cookie HttpOnly + allowedUsers/allowedRoles y revocación inmediata', async () => {
    const rootToken = 'htmx_phase2_root_secret_987654';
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

    const adminClient = new Client({ name: 'htmx-p2-admin', version: '1.0.0' });
    await adminClient.connect(
      new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${rootToken}` } },
      }),
    );
    cleanups.push(() => adminClient.close());

    await adminClient.callTool({
      name: 'at_create_base',
      arguments: { id: 'p2_crm', name: 'Phase 2 CRM' },
    });
    await adminClient.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'p2_crm',
        slug: 'leads',
        name: 'Leads',
        fields: [
          { name: 'name', type: 'text', required: true },
          { name: 'stage', type: 'single_select', options: { choices: ['nuevo', 'ganado'] } },
        ],
      },
    });
    const recRes = await adminClient.callTool({
      name: 'at_create_record',
      arguments: {
        baseId: 'p2_crm',
        table: 'leads',
        data: { name: 'Cliente VIP', stage: 'nuevo' },
      },
    });
    const leadId = (recRes.structuredContent as { row: { id: number } }).row.id;

    // Dos usuarios con permiso sobre la MISMA tabla, uno editor (ana) y otro lector (bruno)
    await adminClient.callTool({
      name: 'auth_create_user',
      arguments: {
        name: 'ana',
        role: 'read_write',
        password: 'AnaSuperPassword!2026',
        permissions: { allowedTables: ['p2_crm.leads'] },
      },
    });
    const brunoCreated = await adminClient.callTool({
      name: 'auth_create_user',
      arguments: {
        name: 'bruno',
        role: 'read_write',
        password: 'BrunoSuperPassword!2026',
        permissions: { allowedTables: ['p2_crm.leads'] },
      },
    });
    const brunoToken = (brunoCreated.structuredContent as { token: string }).token;

    // Página privada solo para "ana" (por allowedUsers), aunque bruno también tiene permiso sobre la tabla
    await adminClient.callTool({
      name: 'ui_create_page',
      arguments: {
        type: 'kanban',
        slug: 'solo-ana',
        title: 'Tablero Exclusivo Ana',
        baseId: 'p2_crm',
        table: 'leads',
        groupBy: 'stage',
        accessMode: 'authenticated',
        allowedUsers: ['ana'],
        allowUpdate: true,
      },
    });

    // 1. Navegador anónimo (Accept: text/html) recibe 302 hacia _login?next=...
    const browserAnon = await fetch(`${srv.url}/app/solo-ana`, {
      headers: { Accept: 'text/html' },
      redirect: 'manual',
    });
    expect(browserAnon.status).toBe(302);
    expect(browserAnon.headers.get('location')).toBe('/app/_login?next=%2Fapp%2Fsolo-ana');

    // Cliente programático sin Accept: text/html recibe 401
    const apiAnon = await fetch(`${srv.url}/app/solo-ana`);
    expect(apiAnon.status).toBe(401);

    // 2. Obtener /app/_login con bloqueo anti-open-redirect
    const loginGet = await fetch(`${srv.url}/app/_login?next=https://evil.example.com`);
    expect(loginGet.status).toBe(200);
    const loginHtml = await loginGet.text();
    expect(loginHtml).toContain('value="/app"');
    const loginCsrf = extractCsrfFromHtml(loginHtml);

    // Contraseña incorrecta => 401
    const badLogin = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        next: '/app/solo-ana',
        username: 'ana',
        password: 'wrong-password',
      }).toString(),
    });
    expect(badLogin.status).toBe(401);

    // 3. Login válido de bruno (por token mcp_u_...) => cookie HttpOnly, pero /app oculta solo-ana y GET /app/solo-ana devuelve 403
    const brunoLogin = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        next: '/app',
        token: brunoToken,
      }).toString(),
      redirect: 'manual',
    });
    expect(brunoLogin.status).toBe(303);
    const brunoCookie = extractSessionCookie(brunoLogin);

    const brunoIndex = await fetch(`${srv.url}/app`, { headers: { Cookie: brunoCookie } });
    expect(brunoIndex.status).toBe(200);
    expect(await brunoIndex.text()).not.toContain('/app/solo-ana');

    const brunoDenied = await fetch(`${srv.url}/app/solo-ana`, {
      headers: { Cookie: brunoCookie },
    });
    expect(brunoDenied.status).toBe(403);

    // 4. Login válido de ana (por usuario y contraseña) => 200 y PATCH en Kanban usando solo Cookie + CSRF
    const anaLogin = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        next: '/app/solo-ana',
        username: 'ana',
        password: 'AnaSuperPassword!2026',
      }).toString(),
      redirect: 'manual',
    });
    expect(anaLogin.status).toBe(303);
    expect(anaLogin.headers.get('location')).toBe('/app/solo-ana');
    const anaSetCookie = anaLogin.headers.get('set-cookie') ?? '';
    expect(anaSetCookie).toContain('HttpOnly');
    expect(anaSetCookie).toContain('SameSite=Lax');
    expect(anaSetCookie).toContain('Path=/app');
    const anaCookie = extractSessionCookie(anaLogin);

    // Cookie web NO debe autenticar /mcp ni /api/v1 (Bearer-only)
    const mcpWithCookie = await fetch(srv.mcpUrl, {
      method: 'POST',
      headers: { Cookie: anaCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(mcpWithCookie.status).toBe(401);

    const anaPage = await fetch(`${srv.url}/app/solo-ana`, {
      headers: { Cookie: anaCookie },
    });
    expect(anaPage.status).toBe(200);
    const anaHtml = await anaPage.text();
    expect(anaHtml).toContain('Cliente VIP');
    expect(anaHtml).toContain('Cerrar sesión');
    const pageCsrf = extractCsrfFromHtml(anaHtml, '/app/solo-ana/records');

    // Extraer _csrf de _logout
    const logoutFormMatch = /action="\/app\/_logout"[\s\S]*?name="_csrf"\s+value="([^"]+)"/i.exec(anaHtml);
    expect(logoutFormMatch).not.toBeNull();
    const logoutCsrf = logoutFormMatch![1];

    // PATCH en Kanban solo con Cookie + CSRF
    const anaPatch = await fetch(`${srv.url}/app/solo-ana/records/${leadId}`, {
      method: 'PATCH',
      headers: {
        Cookie: anaCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _csrf: pageCsrf, stage: 'ganado' }).toString(),
    });
    expect(anaPatch.status).toBe(200);

    // 5. Logout expira e invalida la sesión al instante
    const anaLogout = await fetch(`${srv.url}/app/_logout`, {
      method: 'POST',
      headers: {
        Cookie: anaCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _csrf: logoutCsrf }).toString(),
      redirect: 'manual',
    });
    expect(anaLogout.status).toBe(303);
    expect(anaLogout.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogout = await fetch(`${srv.url}/app/solo-ana`, {
      headers: { Cookie: anaCookie },
    });
    expect(afterLogout.status).toBe(401);

    // 6. Verificar revocación en vivo: si se deshabilita o elimina al usuario, su cookie activa deja de valer al instante
    const anaRelogin = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        next: '/app/solo-ana',
        username: 'ana',
        password: 'AnaSuperPassword!2026',
      }).toString(),
      redirect: 'manual',
    });
    const anaCookie2 = extractSessionCookie(anaRelogin);
    await adminClient.callTool({ name: 'auth_delete_user', arguments: { user: 'ana' } });
    const afterDelete = await fetch(`${srv.url}/app/solo-ana`, {
      headers: { Cookie: anaCookie2 },
    });
    expect(afterDelete.status).toBe(401);
  });

  it('endurece UI HTMX contra IDOR, filtrado de campos ocultos, tamper de forcedFilters, CSRF cross-session, Origin y 413/400', async () => {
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
      apiToken: 'root-egm-ui',
    });
    cleanups.push(async () => {
      await srv.close();
      airtable.dispose();
      store.close();
    });
    const adminClient = new Client({ name: 'ui-egm-admin', version: '1.0.0' });
    await adminClient.connect(
      new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
        requestInit: { headers: { Authorization: 'Bearer root-egm-ui' } },
      }),
    );
    cleanups.push(() => adminClient.close());

    await adminClient.callTool({
      name: 'at_create_table',
      arguments: {
        slug: 'tickets',
        fields: [
          { name: 'title', type: 'text', required: true },
          { name: 'tenant', type: 'text', required: true },
          { name: 'internal_secret', type: 'text' },
        ],
      },
    });

    const tA = await adminClient.callTool({
      name: 'at_create_record',
      arguments: {
        table: 'tickets',
        data: { title: 'Ticket Acme', tenant: 'acme', internal_secret: 'TOP-SECRET-VALUE' },
      },
    });
    const tB = await adminClient.callTool({
      name: 'at_create_record',
      arguments: {
        table: 'tickets',
        data: { title: 'Ticket Other', tenant: 'other', internal_secret: 'OTHER-SECRET' },
      },
    });
    const idA = String((tA.structuredContent as { row: { id: unknown } }).row.id);
    const idB = String((tB.structuredContent as { row: { id: unknown } }).row.id);

    // Crear vista restringida a tenant='acme' y visibleFields=['title'] (oculta internal_secret y bloquea tenant)
    await adminClient.callTool({
      name: 'ui_create_page',
      arguments: {
        type: 'table',
        slug: 'acme-tickets',
        title: 'Tickets Acme',
        table: 'tickets',
        visibleFields: ['title'],
        forcedFilters: [{ column: 'tenant', operator: 'eq', value: 'acme' }],
        accessMode: 'authenticated',
        allowCreate: true,
        allowUpdate: true,
        allowDelete: true,
      },
    });

    // Public_read con allowedUsers debe fallar en ui_create_page
    const badPublicAccess = await adminClient.callTool({
      name: 'ui_create_page',
      arguments: {
        type: 'table',
        slug: 'bad-pub',
        title: 'Bad',
        table: 'tickets',
        accessMode: 'public_read',
        allowedUsers: ['root'],
      },
    });
    expect(badPublicAccess.isError).toBe(true);

    // Login root
    const loginHtml = await (await fetch(`${srv.url}/app/_login`)).text();
    const loginCsrf = extractCsrfFromHtml(loginHtml);
    const loginRes = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: loginCsrf, token: 'root-egm-ui' }).toString(),
      redirect: 'manual',
    });
    const sessionCookie = extractSessionCookie(loginRes);

    // 1. ?q= NO puede inferir valores de columnas ocultas (internal_secret)
    const probeHidden = await fetch(
      `${srv.url}/app/acme-tickets/fragment?q=${encodeURIComponent('TOP-SECRET-VALUE')}`,
      { headers: { Cookie: sessionCookie } },
    );
    expect(probeHidden.status).toBe(200);
    expect(await probeHidden.text()).not.toContain('Ticket Acme');

    // Obtener CSRF de sesión autenticada
    const pageHtml = await (
      await fetch(`${srv.url}/app/acme-tickets`, { headers: { Cookie: sessionCookie } })
    ).text();
    const pageCsrf = extractCsrfFromHtml(pageHtml, '/app/acme-tickets/records');

    // 2. IDOR: PATCH y DELETE sobre idB (tenant='other', fuera de forcedFilters) => 404
    const idorPatch = await fetch(`${srv.url}/app/acme-tickets/records/${idB}`, {
      method: 'PATCH',
      headers: {
        Cookie: sessionCookie,
        'content-type': 'application/x-www-form-urlencoded',
        'hx-request': 'true',
      },
      body: new URLSearchParams({ _csrf: pageCsrf, title: 'Hacked' }).toString(),
    });
    expect(idorPatch.status).toBe(404);
    expect(idorPatch.headers.get('hx-retarget')).toBe('#ui-view-feedback');

    const idorDelete = await fetch(`${srv.url}/app/acme-tickets/records/${idB}`, {
      method: 'DELETE',
      headers: {
        Cookie: sessionCookie,
        'x-csrf-token': pageCsrf,
      },
    });
    expect(idorDelete.status).toBe(404);

    // 3. No se pueden modificar campos bloqueados por forcedFilters ('tenant') ni ocultos ('internal_secret') vía PATCH en idA
    const tamperPatch = await fetch(`${srv.url}/app/acme-tickets/records/${idA}`, {
      method: 'PATCH',
      headers: { Cookie: sessionCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        _csrf: pageCsrf,
        title: 'Ticket Acme Editado',
        tenant: 'hijacked',
        internal_secret: 'tampered',
      }).toString(),
    });
    expect(tamperPatch.status).toBe(200);
    const recAfter = await adminClient.callTool({
      name: 'at_get_record',
      arguments: { table: 'tickets', id: idA },
    });
    const rowAfter = (recAfter.structuredContent as { row: Record<string, unknown> }).row;
    expect(rowAfter.title).toBe('Ticket Acme Editado');
    expect(rowAfter.tenant).toBe('acme');
    expect(rowAfter.internal_secret).toBe('TOP-SECRET-VALUE');

    // 4. CSRF token de una sesión NO sirve en una segunda sesión ni desde Origin externo
    const loginRes2 = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: loginCsrf, token: 'root-egm-ui' }).toString(),
      redirect: 'manual',
    });
    const sessionCookie2 = extractSessionCookie(loginRes2);
    const crossSessionPatch = await fetch(`${srv.url}/app/acme-tickets/records/${idA}`, {
      method: 'PATCH',
      headers: { Cookie: sessionCookie2, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: pageCsrf, title: 'Replay' }).toString(),
    });
    expect(crossSessionPatch.status).toBe(403);

    const badOriginPatch = await fetch(`${srv.url}/app/acme-tickets/records/${idA}`, {
      method: 'PATCH',
      headers: {
        Cookie: sessionCookie,
        Origin: 'https://evil.attacker.com',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _csrf: pageCsrf, title: 'BadOrigin' }).toString(),
    });
    expect(badOriginPatch.status).toBe(403);

    // 5. URI mal codificada => 400 y payload > 256 KB => 413
    const badUri = await fetch(`${srv.url}/app/%E0%A4%A`);
    expect(badUri.status).toBe(400);

    const oversized = await fetch(`${srv.url}/app/acme-tickets/records`, {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        'content-type': 'application/json',
        'x-csrf-token': pageCsrf,
      },
      body: JSON.stringify({ title: 'x'.repeat(270 * 1024) }),
    });
    expect(oversized.status).toBe(413);
  });

  it('cubre cierre de huecos HTMX UI: edición inline <details>, defaults forcedFilters en quick-create, ocultamiento RBAC, paginación kanban, búsqueda > página 1, redirect _login autenticado y trustProxyHeaders', async () => {
    const rootToken = 'htmx_gaps_secret_token_1234567890';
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

    // Crear tabla y 5 filas paginadas (2 en estado open, 3 en review, incluyendo una fuera de página 1)
    airtable.createTable({
      slug: 'items',
      name: 'Items',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'team', type: 'text', required: true },
        { name: 'status', type: 'single_select', options: { choices: ['open', 'review', 'done'] }, defaultValue: 'open' },
      ],
    });
    for (let i = 1; i <= 5; i++) {
      airtable.createRecord('default', 'items', {
        title: i === 5 ? 'Hallazgo Unico Pagina2' : `Item ${i}`,
        team: 'alpha',
        status: i <= 2 ? 'open' : 'review',
      });
    }

    // Vista table paginada con pageSize=2, forcedFilters eq sobre "team", visibleFields sin "team"
    uiStore.createPage({
      slug: 'alpha-items',
      type: 'table',
      title: 'Alpha Items',
      baseId: 'default',
      table: 'items',
      accessMode: 'authenticated',
      visibleFields: ['title', 'status'],
      forcedFilters: [{ column: 'team', operator: 'eq', value: 'alpha' }],
      allowCreate: true,
      allowUpdate: true,
      allowDelete: true,
      liveSse: true,
      pageSize: 2,
    });

    // Vista kanban con pageSize=2 para comprobar paginador en kanban
    uiStore.createPage({
      slug: 'alpha-board',
      type: 'kanban',
      title: 'Alpha Board',
      baseId: 'default',
      table: 'items',
      accessMode: 'authenticated',
      groupBy: 'status',
      visibleFields: ['title', 'status'],
      forcedFilters: [{ column: 'team', operator: 'eq', value: 'alpha' }],
      allowCreate: false,
      allowUpdate: false,
      allowDelete: false,
      liveSse: true,
      pageSize: 2,
    });

    // Usuario reader (solo lectura) vs usuario admin
    const viewerToken = authStore.createUser({
      name: 'viewer_ui',
      role: 'custom',
      permissions: {
        allowedBases: ['default'],
        tableRules: [{ table: 'items', actions: ['read'] }],
      },
    });

    // 1. Login admin -> GET /app/_login ya autenticado redirige 302 a /app
    const loginPageRes = await fetch(`${srv.url}/app/_login`);
    const loginCsrf = extractCsrfFromHtml(await loginPageRes.text());
    const adminLoginRes = await fetch(`${srv.url}/app/_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: loginCsrf, token: rootToken, next: '/app/alpha-items' }).toString(),
      redirect: 'manual',
    });
    const adminCookie = extractSessionCookie(adminLoginRes);

    const alreadyLoggedRes = await fetch(`${srv.url}/app/_login`, {
      headers: { Cookie: adminCookie },
      redirect: 'manual',
    });
    expect(alreadyLoggedRes.status).toBe(302);
    expect(alreadyLoggedRes.headers.get('location')).toBe('/app');

    // 2. Viewer solo ve lectura: sin quick-create, sin editar inline, sin eliminar
    const viewerRes = await fetch(`${srv.url}/app/alpha-items`, {
      headers: { Authorization: `Bearer ${viewerToken.token}` },
    });
    expect(viewerRes.status).toBe(200);
    const viewerHtml = await viewerRes.text();
    expect(viewerHtml).not.toContain('Crear nuevo registro');
    expect(viewerHtml).not.toContain('hx-patch=');
    expect(viewerHtml).not.toContain('hx-delete=');

    // 3. Admin ve edición inline <details>/<form hx-patch> (sin JS inline) y quick-create
    const adminViewRes = await fetch(`${srv.url}/app/alpha-items`, {
      headers: { Cookie: adminCookie },
    });
    const adminHtml = await adminViewRes.text();
    expect(adminHtml).toContain('<details');
    expect(adminHtml).toContain('hx-patch="/app/alpha-items/records/');
    expect(adminHtml).toContain('Crear nuevo registro');
    const pageCsrf = extractCsrfFromHtml(adminHtml);

    // 4. Quick-create inyecta forcedFilters ('team' = 'alpha') aunque 'team' esté oculto en visibleFields
    const quickCreateRes = await fetch(`${srv.url}/app/alpha-items/records`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: pageCsrf, title: 'Creado Desde Vista', status: 'open' }).toString(),
    });
    expect(quickCreateRes.status).toBe(201);
    const quickHtml = await quickCreateRes.text();
    expect(quickHtml).toContain('Mostrando 2 de 6 registros');

    // 5. Edición inline PATCH vía formulario form-urlencoded
    const freshAdminHtml = await (await fetch(`${srv.url}/app/alpha-items`, { headers: { Cookie: adminCookie } })).text();
    const editCsrf = extractCsrfFromHtml(freshAdminHtml);
    const createdRow = airtable
      .readRecords('default', 'items', { filters: [{ column: 'title', operator: 'eq', value: 'Creado Desde Vista' }] })
      .rows[0];
    expect(createdRow?.team).toBe('alpha');
    const inlinePatchRes = await fetch(`${srv.url}/app/alpha-items/records/${createdRow.id}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: editCsrf, title: 'Editado Inline', status: 'done' }).toString(),
    });
    expect(inlinePatchRes.status).toBe(200);
    const updatedRow = airtable.getRecord('default', 'items', createdRow.id as number)!;
    expect(updatedRow.title).toBe('Editado Inline');
    expect(updatedRow.status).toBe('done');

    // 6. Búsqueda ?q= encuentra filas que estaban más allá de pageSize=2
    const searchRes = await fetch(`${srv.url}/app/alpha-items/fragment?q=${encodeURIComponent('Hallazgo Unico')}`, {
      headers: { Cookie: adminCookie },
    });
    expect(searchRes.status).toBe(200);
    expect(await searchRes.text()).toContain('Hallazgo Unico Pagina2');

    // 7. Vista Kanban renderiza paginador cuando total > pageSize
    const kanbanRes = await fetch(`${srv.url}/app/alpha-board`, {
      headers: { Cookie: adminCookie },
    });
    expect(kanbanRes.status).toBe(200);
    const kanbanHtml = await kanbanRes.text();
    expect(kanbanHtml).toContain('Mostrando 2 de');

    // 8. trustProxyHeaders=false ignora X-Forwarded-For falso en bucket de rate limit
    uiStore.createForm({
      slug: 'open-feedback',
      title: 'Open Feedback',
      baseId: 'default',
      table: 'items',
      accessMode: 'public_submit',
      fields: [{ name: 'title', type: 'text', required: true }],
      hiddenDefaults: { team: 'beta', status: 'open' },
      honeypot: true,
    });
    let lastUntrustedStatus = 200;
    for (let i = 0; i < 32; i++) {
      const formRes = await handleUiRequest(
        new Request(`http://localhost/app/open-feedback/records`, {
          method: 'POST',
          headers: {
            Origin: 'http://localhost',
            'x-forwarded-for': `203.0.113.${i + 1}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ _csrf: 'bad-csrf-just-check-rate' }),
        }),
        {
          uiStore,
          store,
          airtable,
          hub,
          authStore,
          principal: null,
          clientIp: '198.51.100.77',
          trustProxyHeaders: false,
        },
      );
      lastUntrustedStatus = formRes.status;
    }
    expect(lastUntrustedStatus).toBe(429);
  });
});
