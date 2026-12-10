import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerNotifier } from '@modelcontextprotocol/server';
import {
  DurableObjectSqlDriver,
  type DurableObjectStorageLike,
} from '../src/db/durableObjectSqlDriver.js';
import { SqliteStoreCore } from '../src/db/sqliteStoreCore.js';
import { EventHub } from '../src/events/eventHub.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { applyBaseTemplate } from '../src/airtable/templates.js';

function createMockDurableObjectStorage(): {
  storage: DurableObjectStorageLike;
  close: () => void;
} {
  const db = new DatabaseSync(':memory:');
  let depth=0;
  const storage: DurableObjectStorageLike = {
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ) {
        if (bindings.length === 0) {
          const trimmed = query.trim().toLowerCase();
          if (trimmed.startsWith('select') || trimmed.startsWith('pragma table_info')) {
            const rows = db.prepare(query).all() as unknown as T[];
            return { toArray: () => rows };
          }
          db.exec(query);
          return { toArray: () => [] as T[] };
        }
        const stmt = db.prepare(query);
        const trimmed = query.trim().toLowerCase();
        if (trimmed.startsWith('select') || trimmed.startsWith('pragma')) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as unknown as T[];
          return { toArray: () => rows };
        }
        stmt.run(...(bindings as SQLInputValue[]));
        return { toArray: () => [] as T[] };
      },
    },
    transactionSync<T>(closure: () => T): T {
      const level=depth++;
      db.exec(level===0?'BEGIN IMMEDIATE':`SAVEPOINT sp_${level}`);
      try {
        const res = closure();
        db.exec(level===0?'COMMIT':`RELEASE SAVEPOINT sp_${level}`);
        return res;
      } catch (err) {
        try {
          db.exec(level===0?'ROLLBACK':`ROLLBACK TO SAVEPOINT sp_${level}; RELEASE SAVEPOINT sp_${level}`);
        } catch {
          // ignore
        }
        throw err;
      } finally { depth--; }
    },
  };

  return { storage, close: () => db.close() };
}

describe('Cloudflare DurableObjectSqlDriver + EventHub ServerNotifier', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('ejecuta SqliteStoreCore, AirtableEngine y plantilla CRM sobre DurableObjectSqlDriver', () => {
    const mock = createMockDurableObjectStorage();
    cleanups.push(mock.close);

    const updatedUris: string[] = [];
    let resourcesChangedCount = 0;

    const notifier: ServerNotifier = {
      toolsChanged: () => {},
      promptsChanged: () => {},
      resourcesChanged: () => {
        resourcesChangedCount++;
      },
      resourceUpdated: (uri: string) => {
        updatedUris.push(uri);
      },
    };

    const waitUntilPromises: Promise<unknown>[] = [];
    const hub = new EventHub({
      waitUntil: (p) => waitUntilPromises.push(p),
    });
    hub.addNotifier(notifier);

    const driver = new DurableObjectSqlDriver(mock.storage);
    const store = new SqliteStoreCore(
      driver,
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub);
    cleanups.push(() => airtable.dispose());

    const crm = applyBaseTemplate(airtable, {
      templateId: 'crm',
      includeSampleData: true,
    });

    expect(crm.base.id).toBe('crm');
    expect(crm.seededRecords.deals).toBe(3);
    expect(crm.seededRecords.activities).toBe(1);

    const kanban = crm.views.find((v) => v.name === 'Pipeline Kanban')!;
    const res = airtable.queryView(kanban.id);
    expect(res.groups?.won).toHaveLength(1);
    expect(res.groups?.won[0].weighted_amount).toBe(12000);

    // Verifica que EventHub notificó al ServerNotifier externo (handler.notify de agents/mcp/server)
    expect(resourcesChangedCount).toBeGreaterThan(0);
    expect(updatedUris).toContain('sqlite://events/feed');
    expect(updatedUris).toContain(kanban.resourceUri);
    expect(updatedUris).toContain(crm.automations[0].resourceUri);
  });
});
