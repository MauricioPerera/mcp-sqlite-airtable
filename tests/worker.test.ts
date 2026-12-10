import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import worker, { AirtableMcpAgent, type Env } from '../src/worker.js';
import type { DurableObjectStorageLike } from '../src/db/durableObjectSqlDriver.js';

function createSqliteBackedDoStorage(db: DatabaseSync): DurableObjectStorageLike & {
  kv: {
    get: (key: string) => unknown;
    put: (key: string, value: unknown) => void;
    delete: (key: string) => boolean;
    list: () => Map<string, unknown>;
  };
  getAlarm: () => Promise<number | null>;
  setAlarm: (_ts: number) => Promise<void>;
} {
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
        const isMultiStatement =
          bindings.length === 0 && withoutTrailing.includes(';');

        if (isMultiStatement) {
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
          // Emulate Cloudflare DO SqlStorage converting BLOB (Uint8Array) to ArrayBuffer
          const normalized = rows.map((row) => {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              if (v instanceof Uint8Array) {
                out[k] = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
              } else {
                out[k] = v;
              }
            }
            return out as T;
          });
          return {
            toArray: () => normalized,
            [Symbol.iterator]: () => normalized[Symbol.iterator](),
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
      if (level === 0) {
        db.exec('BEGIN IMMEDIATE');
      } else {
        db.exec(`SAVEPOINT sp_${level}`);
      }
      try {
        const res = closure();
        if (level === 0) {
          db.exec('COMMIT');
        } else {
          db.exec(`RELEASE SAVEPOINT sp_${level}`);
        }
        return res;
      } catch (err) {
        try {
          if (level === 0) {
            db.exec('ROLLBACK');
          } else {
            db.exec(`ROLLBACK TO SAVEPOINT sp_${level}; RELEASE SAVEPOINT sp_${level}`);
          }
        } catch {
          // Ignore rollback failure
        }
        throw err;
      } finally {
        depth--;
      }
    },
  };
}

describe('Cloudflare Worker (AirtableMcpAgent + createMcpHandler + DurableObjectSqlDriver)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function createWorkerHarness(envOverrides: Partial<Env> = {}) {
    const workspaces = new Map<
      string,
      { db: DatabaseSync; agent: AirtableMcpAgent; waitUntilPromises: Promise<unknown>[] }
    >();

    const env: Env = {
      ...envOverrides,
      AIRTABLE_MCP: {
        idFromName(name: string) {
          return { name, toString: () => name } as unknown as DurableObjectId;
        },
        get(id: DurableObjectId) {
          const name = (id as unknown as { name: string }).name;
          let entry = workspaces.get(name);
          if (!entry) {
            const db = new DatabaseSync(':memory:');
            cleanups.push(() => db.close());
            const storage = createSqliteBackedDoStorage(db);
            const waitUntilPromises: Promise<unknown>[] = [];
            const ctx = {
              id,
              storage,
              waitUntil: (p: Promise<unknown>) => {
                waitUntilPromises.push(p);
              },
              blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
            } as unknown as DurableObjectState;
            const agent = new AirtableMcpAgent(ctx, env);
            entry = { db, agent, waitUntilPromises };
            workspaces.set(name, entry);
          }
          return {
            __unsafe_ensureInitialized: async () => {},
            fetch: (req: Request) => entry!.agent.onRequest(req),
          } as unknown as DurableObjectStub<AirtableMcpAgent>;
        },
      } as unknown as DurableObjectNamespace<AirtableMcpAgent>,
    };

    const mcpPost = async (
      path: string,
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string> = {},
      id: string | number = 1,
    ) => {
      const req = new Request(`https://worker.example.com${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
          ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
          ...headers,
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
                name: 'worker-test-client',
                version: '1.0.0',
              },
            },
            ...params,
          },
        }),
      });
      return worker.fetch(req, env);
    };

    return { env, workspaces, mcpPost };
  }

  it('falla cerrado (503) sin MCP_API_TOKEN y valida Bearer + CORS + WWW-Authenticate (401)', async () => {
    const { env: closedEnv } = createWorkerHarness({});
    const res503 = await worker.fetch(
      new Request('https://worker.example.com/health'),
      closedEnv,
    );
    expect(res503.status).toBe(503);

    const { env } = createWorkerHarness({
      MCP_API_TOKEN: 'super-secret-token',
      ALLOWED_ORIGINS: 'https://app.example.com',
    });

    // OPTIONS preflight para origen permitido vs rechazado
    const optAllowed = await worker.fetch(
      new Request('https://worker.example.com/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example.com' },
      }),
      env,
    );
    expect(optAllowed.status).toBe(204);
    expect(optAllowed.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com',
    );

    const optDenied = await worker.fetch(
      new Request('https://worker.example.com/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' },
      }),
      env,
    );
    expect(optDenied.status).toBe(403);

    // Token faltante -> 401 con WWW-Authenticate y CORS reflejado para origen permitido
    const unauth = await worker.fetch(
      new Request('https://worker.example.com/health', {
        headers: { Origin: 'https://app.example.com' },
      }),
      env,
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://worker.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(unauth.headers.get('access-control-allow-origin')).toBe(
      'https://app.example.com',
    );

    // Bearer case-insensitive válido -> 200
    const ok = await worker.fetch(
      new Request('https://worker.example.com/w/acme/health', {
        headers: {
          Authorization: 'bearer super-secret-token',
          Origin: 'https://app.example.com',
        },
      }),
      env,
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { status: string; runtime: string };
    expect(body.status).toBe('ok');
    expect(body.runtime).toBe('cloudflare-workers-agents');

    // Origen no listado en ALLOWED_ORIGINS rechazado por createMcpHandler con 403
    const badOriginMcp = await worker.fetch(
      new Request('https://worker.example.com/w/acme/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer super-secret-token',
          Origin: 'https://evil.example.com',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '{}',
      }),
      env,
    );
    expect(badOriginMcp.status).toBe(403);
  });

  it('rechaza workspaceId inválido con 400 en /w/... y en cabecera X-Workspace-Id', async () => {
    const { env } = createWorkerHarness({ ALLOW_UNAUTHENTICATED_DEV: 'true' });

    const badPath = await worker.fetch(
      new Request('https://worker.example.com/w/org.invalid/mcp', { method: 'POST' }),
      env,
    );
    expect(badPath.status).toBe(400);

    const badHeader = await worker.fetch(
      new Request('https://worker.example.com/mcp', {
        method: 'POST',
        headers: { 'X-Workspace-Id': 'bad workspace!' },
      }),
      env,
    );
    expect(badHeader.status).toBe(400);
  });

  it('aísla workspaces (/w/alpha vs /w/beta), ejecuta tools MCP reales, codifica BLOBs y sirve events/stream SSE', async () => {
    const { env, mcpPost } = createWorkerHarness({ MCP_API_TOKEN: 'tok' });
    const auth = {
      Authorization: 'Bearer tok',
      Host: 'worker.example.com',
    };

    // 1. Discovery MCP 2026-07-28 (server/discover) en alpha
    const initRes = await mcpPost(
      '/w/alpha/mcp',
      'server/discover',
      {},
      auth,
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: Record<string, unknown>;
    };
    expect(JSON.stringify(initJson.result)).toContain('agentbase');
    expect(JSON.stringify(initJson.result)).toContain('2026-07-28');

    // 2. Crear base/tabla/registro Airtable en workspace alpha
    const createTableRes = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'at_create_table',
        arguments: {
          slug: 'assets',
          fields: [{ name: 'title', type: 'text', required: true }],
        },
      },
      auth,
      2,
    );
    const createTableJson = (await createTableRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: unknown;
    };
    expect(createTableRes.status).toBe(200);
    expect(createTableJson.error).toBeUndefined();
    expect(createTableJson.result?.isError).toBeFalsy();

    const createRecRes = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'at_create_record',
        arguments: { table: 'assets', data: { title: 'Logo Alpha' } },
      },
      auth,
      3,
    );
    const createRecJson = (await createRecRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: { row: { title: string } } };
      error?: unknown;
    };
    expect(createRecJson.error).toBeUndefined();
    expect(createRecJson.result?.isError, JSON.stringify(createRecJson.result)).toBeFalsy();
    expect(createRecJson.result?.structuredContent?.row.title).toBe('Logo Alpha');

    // 3. Crear tabla con BLOB y verificar ArrayBuffer -> base64 en DO SQLite
    await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'sqlite_create_table',
        arguments: {
          table: 'blobs',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
            { name: 'payload', type: 'BLOB' },
          ],
        },
      },
      auth,
      4,
    );

    // Insertar BLOB mediante createRecord usando arreglo convertido o parámetro
    const blobReadRes = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'sqlite_query_readonly',
        arguments: { sql: "SELECT CAST('hi' AS BLOB) AS raw_bytes" },
      },
      auth,
      5,
    );
    const blobJson = (await blobReadRes.json()) as {
      result: { structuredContent: { rows: Array<{ raw_bytes: string }> } };
    };
    expect(blobJson.result.structuredContent.rows[0].raw_bytes).toBe('aGk=');

    // 4. Verificar aislamiento en workspace beta (no debe ver las tablas de alpha)
    const betaHealthRes = await worker.fetch(
      new Request('https://worker.example.com/w/beta/health', { headers: auth }),
      env,
    );
    expect(betaHealthRes.status).toBe(200);

    const betaTablesRes = await mcpPost(
      '/mcp',
      'tools/call',
      { name: 'sqlite_list_tables', arguments: {} },
      { ...auth, 'X-Workspace-Id': 'beta' },
      6,
    );
    const betaTablesJson = (await betaTablesRes.json()) as {
      result: { structuredContent: { tables: unknown[] } };
    };
    expect(betaTablesJson.result.structuredContent.tables).toEqual([expect.objectContaining({name:'agentbase_alerts',rowCount:0})]);

    // 5. Abrir SEP-3415 events/stream en alpha y verificar Upgrade SSE + replay de evento
    const streamRes = await mcpPost(
      '/w/alpha/mcp',
      'events/stream',
      {
        name: 'sqlite.record.changed',
        arguments: { table: 'assets' },
        cursor: Buffer.from(JSON.stringify({ seq: 0 }), 'utf8').toString('base64url'),
        heartbeatMs: 0,
      },
      auth,
      7,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    for (let i = 0; i < 6; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes('Logo Alpha')) break;
    }
    await reader.cancel();
    expect(collected).toContain('notifications/events/active');
    expect(collected).toContain('Logo Alpha');
  });

  it('permite a root admin crear usuario de solo lectura por workspace en DO y aisla tokens entre workspaces', async () => {
    const { env, mcpPost } = createWorkerHarness({
      MCP_API_TOKEN: 'worker-root-token',
    });
    const rootHeaders = {
      Authorization: 'Bearer worker-root-token',
      Host: 'worker.example.com',
    };

    // Root crea tabla public_notes y usuario read_only solo en alpha
    await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'sqlite_create_table',
        arguments: {
          table: 'public_notes',
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
            { name: 'title', type: 'TEXT', notNull: true },
          ],
        },
      },
      rootHeaders,
      1,
    );
    await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'sqlite_create_record',
        arguments: { table: 'public_notes', data: { title: 'Nota Edge' } },
      },
      rootHeaders,
      2,
    );
    const userRes = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'auth_create_user',
        arguments: {
          name: 'alpha-reader',
          role: 'read_only',
          permissions: { allowedTables: ['public_notes'] },
        },
      },
      rootHeaders,
      3,
    );
    const userJson = (await userRes.json()) as {
      result: { structuredContent: { token: string } };
    };
    const userToken = userJson.result.structuredContent.token;
    const userHeaders = {
      Authorization: `Bearer ${userToken}`,
      Host: 'worker.example.com',
    };

    // Usuario read_only lee en alpha, se bloquea escritura en alpha, y recibe 401 en beta
    const okRead = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      { name: 'sqlite_read_records', arguments: { table: 'public_notes' } },
      userHeaders,
      4,
    );
    expect(okRead.status).toBe(200);
    const readJson = (await okRead.json()) as {
      result: { structuredContent: { total: number } };
    };
    expect(readJson.result.structuredContent.total).toBe(1);

    const denyWrite = await mcpPost(
      '/w/alpha/mcp',
      'tools/call',
      {
        name: 'sqlite_create_record',
        arguments: { table: 'public_notes', data: { title: 'No autorizado' } },
      },
      userHeaders,
      5,
    );
    const denyWriteJson = (await denyWrite.json()) as { result: { isError: boolean } };
    expect(denyWriteJson.result.isError).toBe(true);

    const denyOtherWs = await worker.fetch(
      new Request('https://worker.example.com/w/beta/health', {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
      env,
    );
    expect(denyOtherWs.status).toBe(401);

    // API REST /w/<ws>/api/v1/... respeta el mismo RBAC por workspace y token de agente
    const restReadRes = await worker.fetch(
      new Request('https://worker.example.com/w/alpha/api/v1/tables/public_notes/records', {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
      env,
    );
    expect(restReadRes.status).toBe(200);
    const restReadJson = (await restReadRes.json()) as { rows: Array<{ title: string }> };
    expect(restReadJson.rows[0].title).toBe('Nota Edge');

    const restWriteDenied = await worker.fetch(
      new Request('https://worker.example.com/w/alpha/api/v1/tables/public_notes/records', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${userToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Bloqueado por REST' }),
      }),
      env,
    );
    expect(restWriteDenied.status).toBe(403);

    const restBetaDenied = await worker.fetch(
      new Request('https://worker.example.com/w/beta/api/v1/tables/public_notes/records', {
        headers: { Authorization: `Bearer ${userToken}` },
      }),
      env,
    );
    expect(restBetaDenied.status).toBe(401);
  });

  it('aplica ALLOWED_HOSTNAMES a todas las rutas, rechaza X-Workspace-Id en /app y no provisiona DO vacío al sondear /w/ghost/app', async () => {
    const { env, workspaces, mcpPost } = createWorkerHarness({
      MCP_API_TOKEN: 'worker-secret',
      ALLOWED_HOSTNAMES: 'worker.example.com',
    });

    // Host no permitido en /app y /api/v1 -> 403 antes de despertar el DO
    const badHostApp = await worker.fetch(
      new Request('https://evil.example.com/app/_login'),
      env,
    );
    expect(badHostApp.status).toBe(403);

    const badHostApi = await worker.fetch(
      new Request('https://evil.example.com/api/v1/me', {
        headers: { Authorization: 'Bearer worker-secret' },
      }),
      env,
    );
    expect(badHostApi.status).toBe(403);

    // X-Workspace-Id en /app -> 400
    const xwsOnApp = await worker.fetch(
      new Request('https://worker.example.com/app/_login', {
        headers: { 'X-Workspace-Id': 'alpha' },
      }),
      env,
    );
    expect(xwsOnApp.status).toBe(400);

    // Sondeo anónimo a /w/ghost-ws/app/demo devuelve 404 sin crear tablas ni estado en sqlite
    const probeGhost = await worker.fetch(
      new Request('https://worker.example.com/w/ghost-ws/app/demo'),
      env,
    );
    expect(probeGhost.status).toBe(404);
    const ghostEntry = workspaces.get('ghost-ws');
    expect(ghostEntry).toBeDefined();
    const ghostTables = ghostEntry!.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_mcp_ui_pages'`)
      .all();
    expect(ghostTables.length).toBe(0);

    // Bearer mcp_u_... falso en workspace nuevo tampoco provisiona DO SQLite
    const bogusUserProbe = await worker.fetch(
      new Request('https://worker.example.com/w/ghost-token-ws/health', {
        headers: { Authorization: 'Bearer mcp_u_forgedtoken123' },
      }),
      env,
    );
    expect(bogusUserProbe.status).toBe(401);
    const ghostTokenTables = workspaces
      .get('ghost-token-ws')!
      .db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_mcp_users'`)
      .all();
    expect(ghostTokenTables.length).toBe(0);

    // OpenAPI bajo /w/alpha/api/v1/openapi.json refleja el path del workspace
    await mcpPost('/w/alpha/mcp', 'server/discover', {}, { Authorization: 'Bearer worker-secret' });
    const openapiRes = await worker.fetch(
      new Request('https://worker.example.com/w/alpha/api/v1/openapi.json', {
        headers: { Authorization: 'Bearer worker-secret' },
      }),
      env,
    );
    expect(openapiRes.status).toBe(200);
    const spec = (await openapiRes.json()) as { servers: Array<{ url: string }> };
    expect(spec.servers[0].url).toBe('https://worker.example.com/w/alpha/api/v1');
  });
});
