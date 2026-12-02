import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';
import { EventLogClient, parseFilterArg } from '../src/client/eventLogClient.js';
import { EventLogWriter } from '../src/client/logWriter.js';
import type { EventOccurrence } from '../src/types.js';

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

describe('EventLogClient (100% eventos, sin polling)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupServer() {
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

    store.createTable('orders', [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'customer', type: 'TEXT', notNull: true },
      { name: 'status', type: 'TEXT', notNull: true },
      { name: 'amount', type: 'REAL', notNull: true },
    ]);

    cleanups.push(async () => {
      await httpHandle.close();
      store.close();
    });

    return { store, httpHandle };
  }

  it('parsea argumentos --filter correctamente', () => {
    expect(parseFilterArg('status:eq:paid')).toEqual({
      column: 'status',
      operator: 'eq',
      value: 'paid',
    });
    expect(parseFilterArg('amount:gte:100')).toEqual({
      column: 'amount',
      operator: 'gte',
      value: 100,
    });
    expect(parseFilterArg('tag:in:vip,gold')).toEqual({
      column: 'tag',
      operator: 'in',
      value: ['vip', 'gold'],
    });
    expect(parseFilterArg('notes:is_null')).toEqual({
      column: 'notes',
      operator: 'is_null',
    });
    expect(() => parseFilterArg('sin_dos_puntos')).toThrow();
  });

  it('captura logs en modo stream (SEP-3415 push SSE) y escribe archivo jsonl', async () => {
    const { store, httpHandle } = await setupServer();
    const tempDir = mkdtempSync(join(tmpdir(), 'mcp-log-client-'));
    const logPath = join(tempDir, 'events.jsonl');
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const writer = new EventLogWriter({
      outputPath: logPath,
      format: 'jsonl',
      stdout: false,
    });
    const client = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'stream',
      table: 'orders',
      filters: [{ column: 'amount', operator: 'gte', value: 100 }],
      reconnect: false,
    });

    const captured: EventOccurrence[] = [];
    client.on('event', (occ: EventOccurrence) => {
      captured.push(occ);
      writer.write(occ);
    });

    await client.start();

    // No coincide (amount: 20)
    store.createRecord('orders', { customer: 'Mini', status: 'pending', amount: 20 });

    // Coinciden create, update y delete
    const created = store.createRecord('orders', {
      customer: 'Macro',
      status: 'pending',
      amount: 250,
    });
    store.updateRecords('orders', {
      id: created.row.id as number,
      data: { status: 'paid' },
    });
    store.deleteRecords('orders', { id: created.row.id as number });

    await waitFor(() => (captured.length === 3 ? captured : undefined));
    expect(captured.map((e) => e.data.operation)).toEqual(['create', 'update', 'delete']);
    expect(captured[0].data.after?.customer).toBe('Macro');

    await client.stop();
    await writer.close();

    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    const parsedLines = lines.map((l) => JSON.parse(l) as EventOccurrence);
    expect(parsedLines.map((p) => p.name)).toEqual([
      'sqlite.record.created',
      'sqlite.record.updated',
      'sqlite.record.deleted',
    ]);
  });

  it('captura logs en modo listen (subscriptions/listen 2026-07-28) y limpia la suscripción al detener', async () => {
    const { store, httpHandle } = await setupServer();

    const client = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'listen',
      table: 'orders',
      operations: ['create', 'update'],
      filters: [{ column: 'status', operator: 'eq', value: 'paid' }],
      matchTarget: 'after',
    });

    const captured: EventOccurrence[] = [];
    client.on('event', (occ: EventOccurrence) => {
      captured.push(occ);
    });

    await client.start();
    expect(store.listSubscriptions()).toHaveLength(1);

    // No coincide (status: pending)
    const pendingRow = store.createRecord('orders', {
      customer: 'Pendiente',
      status: 'pending',
      amount: 90,
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(captured).toHaveLength(0);

    // Coincide create paid
    store.createRecord('orders', {
      customer: 'PagadoDirecto',
      status: 'paid',
      amount: 150,
    });

    // Coincide update a paid
    store.updateRecords('orders', {
      id: pendingRow.row.id as number,
      data: { status: 'paid' },
    });

    await waitFor(() => (captured.length === 2 ? captured : undefined));
    expect(captured.map((e) => e.data.after?.customer)).toEqual([
      'PagadoDirecto',
      'Pendiente',
    ]);

    await client.stop();
    expect(store.listSubscriptions()).toHaveLength(0);
  });
});
