import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NodeSqliteDriver } from '../src/db/nodeSqliteDriver.js';
import { extractSqlReferencedTables } from '../src/db/sqlSafety.js';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AuthStore, hashUserToken } from '../src/auth/authStore.js';
import { USER_TOKEN_PREFIX } from '../src/auth/authTypes.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import { EventLogClient } from '../src/client/eventLogClient.js';
import type { EventOccurrence } from '../src/types.js';

function rawStatusCall(options: {
  port: number;
  path: string;
  token?: string;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'GET',
        headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('RBAC: Usuarios, Roles, Tokens por Agente y Aislamiento por Tablas/Bases', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('extractSqlReferencedTables identifica JOIN, comas, CTEs y PRAGMA table_info sin falsos positivos', () => {
    expect(
      extractSqlReferencedTables(
        'WITH recent AS (SELECT * FROM orders WHERE total > 10) SELECT r.id, c.name FROM recent r JOIN customers c ON c.id = r.cid',
      ).sort(),
    ).toEqual(['customers', 'orders']);

    expect(
      extractSqlReferencedTables('SELECT a.id FROM invoices a, line_items b WHERE a.id = b.inv_id').sort(),
    ).toEqual(['invoices', 'line_items']);

    expect(extractSqlReferencedTables('PRAGMA table_info("orders")')).toEqual(['orders']);
  });

  it('AuthStore almacena solo hash SHA-256, soporta expiración, deshabilitación, rotación y borrado', () => {
    const driver = new NodeSqliteDriver(':memory:');
    cleanups.push(() => driver.close());
    const authStore = new AuthStore(driver);

    const created = authStore.createUser({
      name: 'reader-agent',
      role: 'read_only',
      permissions: { allowedTables: ['orders'] },
      createdBy: 'root-admin',
    });

    expect(created.token.startsWith(USER_TOKEN_PREFIX)).toBe(true);
    expect(JSON.stringify(created.user)).not.toContain(created.token);

    const rowInDb = driver.get<{ token_hash: string }>(
      `SELECT "token_hash" FROM "_mcp_users" WHERE "id" = ?`,
      created.user.id,
    );
    expect(rowInDb?.token_hash).toBe(hashUserToken(created.token));

    const p1 = authStore.authenticateToken(created.token);
    expect(p1?.name).toBe('reader-agent');
    expect(p1?.permissions.allowedTables).toEqual(['orders']);

    // Deshabilitado rechaza token
    authStore.updateUser(created.user.id, { enabled: false });
    expect(authStore.authenticateToken(created.token)).toBeNull();

    // Rehabilitado + expirado rechaza token
    authStore.updateUser(created.user.id, {
      enabled: true,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    expect(authStore.authenticateToken(created.token)).toBeNull();

    // Limpiar expiración y rotar token invalida el anterior
    authStore.updateUser(created.user.id, { expiresAt: null });
    const rotated = authStore.rotateUserToken('reader-agent');
    expect(authStore.authenticateToken(created.token)).toBeNull();
    expect(authStore.authenticateToken(rotated.token)?.id).toBe(created.user.id);

    // Eliminar usuario
    const del = authStore.deleteUser('reader-agent');
    expect(del.deleted).toBe(true);
    expect(authStore.authenticateToken(rotated.token)).toBeNull();
  });

  it('aisla permisos E2E por HTTP: admin crea lector solo-orders, editor crm.deals, SQL restringido, rotación y SSE filtrado', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (ev) => hub.publishDbEvent(ev, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const httpHandle = await startHttpServer({
      store,
      hub,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'root-master-secret',
    });
    cleanups.push(async () => {
      await httpHandle.close();
      store.close();
    });

    const connectWithToken = async (tok: string, name: string) => {
      const client = new Client(
        { name, version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      const transport = new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${tok}` } },
      });
      await client.connect(transport);
      cleanups.push(() => client.close().catch(() => {}));
      return client;
    };

    const adminClient = await connectWithToken('root-master-secret', 'root-agent');

    // Admin prepara tablas SQLite (orders y secrets_payroll) + Base Airtable (crm.deals y crm.salaries)
    await adminClient.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'orders',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'item', type: 'TEXT', notNull: true },
        ],
      },
    });
    await adminClient.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'secrets_payroll',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'salary', type: 'REAL', notNull: true },
        ],
      },
    });
    await adminClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'orders', data: { item: 'Laptop' } },
    });
    await adminClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'secrets_payroll', data: { salary: 99999 } },
    });

    await adminClient.callTool({ name: 'at_create_base', arguments: { id: 'crm', name: 'CRM' } });
    await adminClient.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'deals',
        fields: [{ name: 'title', type: 'text', required: true }],
      },
    });
    await adminClient.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'salaries',
        fields: [{ name: 'amount', type: 'number', required: true }],
      },
    });
    await adminClient.callTool({
      name: 'at_create_record',
      arguments: { baseId: 'crm', table: 'deals', data: { title: 'Deal Alfa' } },
    });
    await adminClient.callTool({
      name: 'at_create_record',
      arguments: { baseId: 'crm', table: 'salaries', data: { amount: 8000 } },
    });

    // 1. Admin crea agente solo lectura sobre tabla "orders"
    const readerRes = await adminClient.callTool({
      name: 'auth_create_user',
      arguments: {
        name: 'lector-orders',
        role: 'read_only',
        permissions: { allowedTables: ['orders'] },
      },
    });
    const readerToken = (readerRes.structuredContent as { token: string }).token;

    // 2. Admin crea agente de escritura solo en tabla Airtable "crm.deals" + SQL solo en "orders"
    const scopedRes = await adminClient.callTool({
      name: 'auth_create_user',
      arguments: {
        name: 'crm-deals-sql',
        role: 'custom',
        permissions: {
          actions: ['read', 'create', 'update', 'sql', 'events'],
          allowedBases: ['default', 'crm'],
          allowedTables: ['crm.deals', 'orders'],
          tableRules: [
            { table: 'orders', actions: ['read', 'sql', 'events'] },
          ],
          allowRawSql: true,
        },
      },
    });
    const scopedToken = (scopedRes.structuredContent as { token: string }).token;

    // 3. Probar agente read_only sobre "orders"
    const readerClient = await connectWithToken(readerToken, 'reader-client');
    const whoamiReader = await readerClient.callTool({ name: 'auth_whoami', arguments: {} });
    expect((whoamiReader.structuredContent as { principal: { role: string } }).principal.role).toBe(
      'read_only',
    );

    // Solo ve "orders" en sqlite_list_tables (no ve "secrets_payroll")
    const listedTables = await readerClient.callTool({ name: 'sqlite_list_tables', arguments: {} });
    const tableNames = (listedTables.structuredContent as { tables: Array<{ name: string }> }).tables.map(
      (t) => t.name,
    );
    expect(tableNames).toEqual(['orders']);

    // Puede leer "orders" pero NO puede leer "secrets_payroll", ni escribir, ni usar SQL ni crear usuarios
    const readOrders = await readerClient.callTool({
      name: 'sqlite_read_records',
      arguments: { table: 'orders' },
    });
    expect((readOrders.structuredContent as { total: number }).total).toBe(1);

    const denyPayroll = await readerClient.callTool({
      name: 'sqlite_read_records',
      arguments: { table: 'secrets_payroll' },
    });
    expect(denyPayroll.isError).toBe(true);

    const denyInsert = await readerClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'orders', data: { item: 'Hack' } },
    });
    expect(denyInsert.isError).toBe(true);

    const denySql = await readerClient.callTool({
      name: 'sqlite_query_readonly',
      arguments: { sql: 'SELECT * FROM orders' },
    });
    expect(denySql.isError).toBe(true);

    const denyAdmin = await readerClient.callTool({
      name: 'auth_create_user',
      arguments: { name: 'rogue', role: 'admin' },
    });
    expect(denyAdmin.isError).toBe(true);

    // 4. Stream SSE del lector con table:'*' recibe evento de orders pero NO de secrets_payroll
    const readerStreamEvents: EventOccurrence[] = [];
    const readerStream = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'stream',
      token: readerToken,
      table: '*',
      reconnect: false,
    });
    readerStream.on('event', (ev) => readerStreamEvents.push(ev));
    await readerStream.start();
    cleanups.push(() => readerStream.stop());

    await adminClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'secrets_payroll', data: { salary: 12345 } },
    });
    await adminClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'orders', data: { item: 'Monitor' } },
    });

    await new Promise((r) => setTimeout(r, 200));
    expect(readerStreamEvents.some((e) => e.data.table === 'orders')).toBe(true);
    expect(readerStreamEvents.some((e) => e.data.table === 'secrets_payroll')).toBe(false);

    // 5. Probar agente custom scoped: puede crear en crm.deals y hacer SQL en orders, pero NO tocar crm.salaries ni crear en orders
    const scopedClient = await connectWithToken(scopedToken, 'scoped-client');
    const okDeal = await scopedClient.callTool({
      name: 'at_create_record',
      arguments: { baseId: 'crm', table: 'deals', data: { title: 'Deal Beta' } },
    });
    expect(okDeal.isError).toBeFalsy();

    const denySalaries = await scopedClient.callTool({
      name: 'at_read_records',
      arguments: { baseId: 'crm', table: 'salaries' },
    });
    expect(denySalaries.isError).toBe(true);

    const okSqlOrders = await scopedClient.callTool({
      name: 'sqlite_query_readonly',
      arguments: { sql: 'SELECT item FROM orders' },
    });
    expect(okSqlOrders.isError).toBeFalsy();

    const denySqlPayroll = await scopedClient.callTool({
      name: 'sqlite_query_readonly',
      arguments: { sql: 'SELECT * FROM orders JOIN secrets_payroll ON 1=1' },
    });
    expect(denySqlPayroll.isError).toBe(true);

    const denyWriteOrders = await scopedClient.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'orders', data: { item: 'Denied' } },
    });
    expect(denyWriteOrders.isError).toBe(true);

    // 6. Rotar token de lector invalida inmediatamente el token anterior en HTTP (401)
    const rotatedRes = await adminClient.callTool({
      name: 'auth_rotate_user_token',
      arguments: { user: 'lector-orders' },
    });
    const newReaderToken = (rotatedRes.structuredContent as { token: string }).token;

    expect(await rawStatusCall({ port: httpHandle.port, path: '/health', token: readerToken })).toBe(
      401,
    );
    expect(await rawStatusCall({ port: httpHandle.port, path: '/health', token: newReaderToken })).toBe(
      200,
    );

    // Eliminar usuario revoca también el nuevo token
    await adminClient.callTool({
      name: 'auth_delete_user',
      arguments: { user: 'lector-orders' },
    });
    expect(await rawStatusCall({ port: httpHandle.port, path: '/health', token: newReaderToken })).toBe(
      401,
    );
  });
});
