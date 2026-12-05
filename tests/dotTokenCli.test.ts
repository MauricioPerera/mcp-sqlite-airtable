import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { AuthStore } from '../src/auth/authStore.js';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer } from '../src/mcp/httpServer.js';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/dot-token.mjs', import.meta.url));

describe('AgentBase Dot token CLI', () => {
  const cleanup: (() => void | Promise<void>)[] = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

  async function setup() {
    const store = new SqliteStore(':memory:');
    const hub = new EventHub();
    const airtable = new AirtableEngine(store, hub);
    const authStore = new AuthStore(store.getDriver());
    cleanup.push(() => { airtable.dispose(); store.close(); });
    const root = randomBytes(32).toString('hex');
    const server = await startHttpServer({ store, hub, airtable, authStore, host: '127.0.0.1', port: 0, apiToken: root });
    cleanup.push(() => server.close());
    airtable.createBase('dot_demo', 'Prueba');
    for (const slug of ['respuestas', 'otra_tabla']) {
      airtable.createTable({ baseId: 'dot_demo', slug, fields: [{ name: 'mensaje', type: 'text' }] });
    }
    function run(table: string, extra: string[] = []) {
      return exec(process.execPath, [script, '--url', server.mcpUrl, '--base', 'dot_demo', '--table', table, ...extra],
        { env: { ...process.env, MCP_API_TOKEN: root }, timeout: 10000 });
    }
    return { authStore, root, server, run };
  }

  it('mints an expiring credential for a single table and denies access to neighbors', async () => {
    const { authStore, root, server, run } = await setup();
    const start = Date.now();
    const { stdout, stderr } = await run('respuestas');
    const token = stdout.trim();
    expect(token).toMatch(/^mcp_u_[A-Za-z0-9_-]+$/);
    expect(stderr).not.toContain(token);
    expect(stdout + stderr).not.toContain(root);
    expect(stderr).toContain('dot_demo__respuestas');
    const users = authStore.listUsers();
    expect(users).toHaveLength(1);
    expect(Date.parse(users[0].expiresAt!) - start).toBeGreaterThanOrEqual(30 * 60_000);
    expect(Date.parse(users[0].expiresAt!) - start).toBeLessThan(31 * 60_000);
    const client = new Client({ name: 'dot-token-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.mcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    cleanup.push(() => client.close());
    const describe = (table: string) => client.callTool({ name: 'sqlite_describe_table', arguments: { table } });
    expect((await describe('dot_demo__respuestas')).isError).not.toBe(true);
    expect((await describe('dot_demo__otra_tabla')).isError).toBe(true);
    expect((await client.callTool({
      name: 'at_create_record', arguments: { baseId: 'dot_demo', table: 'respuestas', data: { mensaje: 'no escribir' } },
    })).isError).toBe(true);
  });

  it('does not create a user for missing tables, wildcards or invalid lifetimes', async () => {
    const { authStore, run } = await setup();
    await expect(run('no_existe')).rejects.toMatchObject({
      stdout: '', stderr: expect.stringContaining('No encontré esa tabla'),
    });
    await expect(run('*')).rejects.toMatchObject({ stdout: '' });
    await expect(run('respuestas', ['--ttl-minutes', '999'])).rejects.toMatchObject({ stdout: '' });
    expect(authStore.listUsers()).toHaveLength(0);
  });
});
