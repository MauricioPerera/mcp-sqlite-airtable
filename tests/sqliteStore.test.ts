import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db/sqliteStore.js';
import type { DbEventRecord } from '../src/types.js';

describe('SqliteStore', () => {
  const stores: SqliteStore[] = [];

  function createTestStore(onEvent?: (e: DbEventRecord) => void): SqliteStore {
    const store = new SqliteStore(':memory:', onEvent);
    stores.push(store);
    return store;
  }

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
  });

  it('supports schema management and full CRUD with transactional event logging', () => {
    const emitted: DbEventRecord[] = [];
    const store = createTestStore((e) => emitted.push(e));

    const table = store.createTable('orders', [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'customer', type: 'TEXT', notNull: true },
      { name: 'status', type: 'TEXT', defaultValue: 'pending' },
      { name: 'amount', type: 'REAL', notNull: true },
    ]);

    expect(table.name).toBe('orders');
    expect(table.primaryKey).toBe('id');
    expect(store.listTables().map((t) => t.name)).toEqual(['agentbase_alerts','orders']);

    // Create
    const c1 = store.createRecord('orders', { customer: 'Ana', amount: 120 });
    const c2 = store.createRecord('orders', { customer: 'Luis', status: 'paid', amount: 300 });
    expect(c1.row).toEqual({ id: 1, customer: 'Ana', status: 'pending', amount: 120 });
    expect(c2.row.id).toBe(2);

    // Read with filters, sorting, projection
    const filtered = store.readRecords('orders', {
      filters: [{ column: 'amount', operator: 'gte', value: 100 }],
      orderBy: [{ column: 'amount', direction: 'desc' }],
      columns: ['id', 'customer', 'amount'],
    });
    expect(filtered.total).toBe(2);
    expect(filtered.rows).toEqual([
      { id: 2, customer: 'Luis', amount: 300 },
      { id: 1, customer: 'Ana', amount: 120 },
    ]);

    // Get single record
    expect(store.getRecord('orders', 1)).toEqual({
      id: 1,
      customer: 'Ana',
      status: 'pending',
      amount: 120,
    });

    // Update
    const upd = store.updateRecords('orders', {
      id: 1,
      data: { status: 'paid', amount: 120 },
    });
    expect(upd.updatedCount).toBe(1);
    expect(upd.events[0].changedFields).toEqual(['status']);
    expect(upd.events[0].before?.status).toBe('pending');
    expect(upd.events[0].after?.status).toBe('paid');

    // Delete
    const del = store.deleteRecords('orders', {
      filters: [{ column: 'customer', operator: 'eq', value: 'Luis' }],
    });
    expect(del.deletedCount).toBe(1);
    expect(del.deletedRows[0].customer).toBe('Luis');
    expect(del.events[0].operation).toBe('delete');
    expect(del.events[0].after).toBeNull();

    // Events emitted after commits
    expect(emitted.map((e) => e.operation)).toEqual(['create', 'create', 'update', 'delete']);
  });

  it('blocks unsafe identifiers, unguarded bulk mutations, and non-readonly SQL', () => {
    const store = createTestStore();
    store.createTable('items', [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'name', type: 'TEXT', notNull: true },
    ]);
    store.createRecord('items', { name: 'widget' });

    expect(() =>
      store.createTable('bad; DROP TABLE items;--', [{ name: 'id', type: 'INTEGER' }]),
    ).toThrow();
    expect(() =>
      store.createTable('_mcp_events', [{ name: 'id', type: 'INTEGER' }]),
    ).toThrow();
    expect(() => store.deleteRecords('items', {})).toThrow(/allowDeleteAll/);
    expect(() => store.updateRecords('items', { data: { name: 'x' } })).toThrow(/allowUpdateAll/);
    expect(() => store.queryReadOnly('DELETE FROM items')).toThrow(/read-only/i);
    expect(() => store.queryReadOnly('SELECT * FROM items; DROP TABLE items')).toThrow();
    expect(() => store.queryReadOnly('SELECT * FROM _mcp_events')).toThrow();

    const ro = store.queryReadOnly('SELECT name FROM items WHERE name = ?', ['widget']);
    expect(ro.rows).toEqual([{ name: 'widget' }]);
  });

  it('persists filtered subscriptions and polls with cursor + ack', () => {
    const store = createTestStore();
    store.createTable('tasks', [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'title', type: 'TEXT', notNull: true },
      { name: 'priority', type: 'INTEGER', notNull: true },
    ]);

    const sub = store.createSubscription({
      name: 'high-priority',
      table: 'tasks',
      operations: ['create', 'update'],
      filters: [{ column: 'priority', operator: 'gte', value: 8 }],
    });

    store.createRecord('tasks', { title: 'low', priority: 2 });
    store.createRecord('tasks', { title: 'urgent', priority: 9 });
    store.updateRecords('tasks', { id: 1, data: { priority: 10 } });

    const page1 = store.pollEvents({ subscriptionId: sub.id, limit: 1, ack: true });
    expect(page1.events).toHaveLength(1);
    expect(page1.events[0].after?.title).toBe('urgent');
    expect(page1.hasMore).toBe(true);

    const page2 = store.pollEvents({ subscriptionId: sub.id, limit: 10, ack: true });
    expect(page2.events).toHaveLength(1);
    expect(page2.events[0].operation).toBe('update');
    expect(page2.hasMore).toBe(false);

    const page3 = store.pollEvents({ subscriptionId: sub.id, limit: 10, ack: true });
    expect(page3.events).toHaveLength(0);
  });
});
