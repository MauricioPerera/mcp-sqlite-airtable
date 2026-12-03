import { describe, expect, it } from 'vitest';
import { NodeSqliteDriver } from '../src/db/nodeSqliteDriver.js';
import { SqliteStore } from '../src/db/sqliteStore.js';
import {
  assertReadOnlySql,
  buildSqlWhere,
  extractSqlReferencedTables,
  toPlainRow,
  validateIdentifier,
} from '../src/db/sqlSafety.js';

describe('sqlSafety & NodeSqliteDriver hardening (EGM-B1, EGM-M1, EGM-M3)', () => {
  it('bloquea bypasses por comentarios dentro de literales, CTEs de escritura y tablas reservadas', () => {
    // Bypass clásico con /* ... */ dentro de literal SQL
    expect(() =>
      assertReadOnlySql(
        "SELECT '/*' || (SELECT group_concat(webhook_secret) FROM _mcp_subscriptions) || '*/'",
      ),
    ).toThrow(/not allowed/i);

    // Bypass con -- y salto de línea dentro de literal SQL
    expect(() =>
      assertReadOnlySql(
        "SELECT '--' || (SELECT webhook_secret FROM _mcp_subscriptions)\nFROM orders",
      ),
    ).toThrow(/not allowed/i);

    // CTEs mutantes (WITH ... DELETE / UPDATE / INSERT)
    expect(() =>
      assertReadOnlySql('WITH x AS (SELECT 1) DELETE FROM orders'),
    ).toThrow(/DELETE/i);
    expect(() =>
      assertReadOnlySql("WITH x AS (SELECT 1) UPDATE orders SET status = 'hacked'"),
    ).toThrow(/UPDATE/i);
    expect(() =>
      assertReadOnlySql('WITH x AS (SELECT 1) INSERT INTO orders (name) VALUES (1)'),
    ).toThrow(/INSERT/i);

    // Catálogo SQLite y table-valued functions pragma_*
    expect(() => assertReadOnlySql('SELECT * FROM sqlite_master')).toThrow(/not allowed/i);
    expect(() => assertReadOnlySql('SELECT * FROM sqlite_schema')).toThrow(/not allowed/i);
    expect(() =>
      assertReadOnlySql("SELECT * FROM pragma_table_info('_mcp_subscriptions')"),
    ).toThrow(/not allowed/i);
    expect(() => assertReadOnlySql('PRAGMA table_info("_mcp_events")')).toThrow(
      /not allowed/i,
    );
    expect(() => assertReadOnlySql('PRAGMA query_only = OFF')).toThrow(/allowed/i);

    // Múltiples sentencias o tokens sin cerrar
    expect(() => assertReadOnlySql('SELECT 1; DELETE FROM orders')).toThrow(/Multiple/i);
    expect(() => assertReadOnlySql("SELECT 'unclosed")).toThrow(/Unclosed/i);
    expect(() => assertReadOnlySql('SELECT /* unclosed')).toThrow(/Unclosed/i);
  });

  it('permite consultas legítimas de solo lectura (SELECT, WITH, EXPLAIN, PRAGMA table_info)', () => {
    expect(() => assertReadOnlySql('SELECT id, name FROM orders;')).not.toThrow();
    expect(() =>
      assertReadOnlySql('WITH top_orders AS (SELECT * FROM orders) SELECT * FROM top_orders'),
    ).not.toThrow();
    expect(() => assertReadOnlySql('EXPLAIN SELECT * FROM orders')).not.toThrow();
    expect(() => assertReadOnlySql('PRAGMA table_info(orders)')).not.toThrow();
    expect(() => assertReadOnlySql('PRAGMA table_list')).not.toThrow();
  });

  it('validateIdentifier bloquea _mcp_*, _cf_*, cf_agents_* y sqlite_* salvo allowInternal', () => {
    expect(() => validateIdentifier('_mcp_events')).toThrow();
    expect(() => validateIdentifier('_cf_kv')).toThrow();
    expect(() => validateIdentifier('cf_agents_state')).toThrow();
    expect(() => validateIdentifier('sqlite_master')).toThrow();
    expect(() => assertReadOnlySql('SELECT * FROM cf_agents_state')).toThrow(/not allowed/i);
    expect(validateIdentifier('_mcp_events', { allowInternal: true })).toBe('_mcp_events');
    expect(validateIdentifier('orders')).toBe('orders');
  });

  it('buildSqlWhere soporta neq/not_in con NULL, arreglos vacíos y escape LIKE', () => {
    const neq = buildSqlWhere([{ column: 'status', operator: 'neq', value: 'paid' }]);
    expect(neq.clause).toBe('WHERE ("status" != ? OR "status" IS NULL)');
    expect(neq.params).toEqual(['paid']);

    const emptyIn = buildSqlWhere([{ column: 'id', operator: 'in', value: [] }]);
    expect(emptyIn.clause).toBe('WHERE 1 = 0');

    const emptyNotIn = buildSqlWhere([{ column: 'id', operator: 'not_in', value: [] }]);
    expect(emptyNotIn.clause).toBe('WHERE 1 = 1');

    const notIn = buildSqlWhere([{ column: 'id', operator: 'not_in', value: [1, 2] }]);
    expect(notIn.clause).toBe('WHERE ("id" NOT IN (?, ?) OR "id" IS NULL)');
    expect(notIn.params).toEqual([1, 2]);

    const like = buildSqlWhere([{ column: 'note', operator: 'contains', value: '50%_off\\x' }]);
    expect(like.params).toEqual(['%50\\%\\_off\\\\x%']);
  });

  it('toPlainRow codifica Uint8Array y ArrayBuffer (BLOB DO SQLite) a base64', () => {
    const rawBytes = new Uint8Array([104, 101, 108, 108, 111]); // "hello"
    const arrayBuffer = rawBytes.buffer.slice(0);
    const plain = toPlainRow({
      a: rawBytes,
      b: arrayBuffer,
      c: 'text',
    });
    expect(plain).toEqual({
      a: 'aGVsbG8=',
      b: 'aGVsbG8=',
      c: 'text',
    });
  });

  it('NodeSqliteDriver soporta readOnlyAll con PRAGMA query_only y SAVEPOINT anidados', () => {
    const driver = new NodeSqliteDriver(':memory:');
    try {
      driver.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      driver.transaction(() => {
        driver.run('INSERT INTO items (name) VALUES (?)', 'outer');
        expect(() =>
          driver.transaction(() => {
            driver.run('INSERT INTO items (name) VALUES (?)', 'inner-fail');
            throw new Error('rollback inner');
          }),
        ).toThrow('rollback inner');
        driver.run('INSERT INTO items (name) VALUES (?)', 'outer-2');
      });

      const rows = driver.readOnlyAll<{ name: string }>('SELECT name FROM items ORDER BY id ASC');
      expect(rows.map((r) => r.name)).toEqual(['outer', 'outer-2']);

      expect(() =>
        driver.readOnlyAll("INSERT INTO items (name) VALUES ('blocked')"),
      ).toThrow(/readonly/i);
    } finally {
      driver.close();
    }
  });

  it('bloquea sqlite_sequence, oculta tablas internas en PRAGMA table_list y serializa bigint (design-2-6)', () => {
    expect(() => validateIdentifier('sqlite_sequence')).toThrow();
    expect(() => assertReadOnlySql('SELECT * FROM sqlite_sequence')).toThrow(/not allowed/i);

    const plain = toPlainRow({ big: 9007199254740993n, small: 42n });
    expect(plain).toEqual({ big: '9007199254740993', small: 42 });

    const store = new SqliteStore(':memory:');
    try {
      store.createTable('public_notes', [
        { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
        { name: 'body', type: 'TEXT' },
      ]);
      for (const query of [
        'PRAGMA table_list',
        '/* lead */ PRAGMA table_list',
        '-- lead\nPRAGMA table_list',
      ]) {
        const tableList = store.queryReadOnly(query);
        const names = tableList.rows.map((r) => String(r.name));
        expect(names).toContain('public_notes');
        expect(names.some((n) => n.startsWith('_mcp_') || n.startsWith('sqlite_'))).toBe(false);
      }
    } finally {
      store.close();
    }
  });

  it('extractSqlReferencedTables detecta comma-joins tras subconsulta e ignora TRIM/EXTRACT(... FROM col)', () => {
    const tables1 = extractSqlReferencedTables('SELECT * FROM (SELECT 1 AS a) AS s, secret_payroll');
    expect(tables1).toContain('secret_payroll');

    const tables2 = extractSqlReferencedTables(
      'SELECT * FROM ((SELECT id FROM orders)) AS o, audit_secrets',
    );
    expect(tables2).toContain('orders');
    expect(tables2).toContain('audit_secrets');

    const tables3 = extractSqlReferencedTables(
      "SELECT TRIM('x' FROM title) AS cleaned FROM public_notes",
    );
    expect(tables3).toEqual(['public_notes']);
    expect(tables3).not.toContain('title');

    // Schema-qualified CTE shadowing (main.secret_tbl no debe ocultarse tras WITH secret_tbl AS (...))
    const tables4 = extractSqlReferencedTables(
      'WITH base2__payroll AS (SELECT 1) SELECT * FROM public_notes, main.base2__payroll',
    );
    expect(tables4).toContain('public_notes');
    expect(tables4).toContain('base2__payroll');

    // Table-valued function y INDEXED BY / NOT INDEXED seguidos de comma-join
    const tables5 = extractSqlReferencedTables(
      "SELECT * FROM json_each('[1]'), base2__payroll",
    );
    expect(tables5).toContain('base2__payroll');

    const tables6 = extractSqlReferencedTables(
      'SELECT * FROM public_notes NOT INDEXED, base2__payroll',
    );
    expect(tables6).toContain('public_notes');
    expect(tables6).toContain('base2__payroll');

    const tables7 = extractSqlReferencedTables(
      'SELECT * FROM public_notes INDEXED BY idx_notes, base2__payroll',
    );
    expect(tables7).toContain('public_notes');
    expect(tables7).toContain('base2__payroll');

    // Comma-join después de JOIN ... ON / USING / CROSS JOIN y table-valued function en JOIN
    const tables8 = extractSqlReferencedTables(
      'SELECT * FROM orders JOIN customers ON orders.cid = customers.id, base2__payroll',
    );
    expect(tables8).toEqual(expect.arrayContaining(['orders', 'customers', 'base2__payroll']));

    const tables9 = extractSqlReferencedTables(
      "SELECT * FROM orders LEFT OUTER JOIN json_each('[1]') AS j USING (id), audit_secrets",
    );
    expect(tables9).toEqual(expect.arrayContaining(['orders', 'audit_secrets']));
  });
});
