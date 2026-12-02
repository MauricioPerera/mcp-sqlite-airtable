import type { SqlDriver, SqlParam, SqlRunResult } from './sqlDriver.js';

export interface SqlStorageCursorLike<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  toArray(): T[];
  readonly rowsWritten?: number;
}

export interface DurableObjectStorageLike {
  sql: {
    exec<T extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursorLike<T>;
  };
  transactionSync<T>(closure: () => T): T;
}

export class DurableObjectSqlDriver implements SqlDriver {
  public readonly driverName = 'durable-object' as const;

  constructor(private readonly storage: DurableObjectStorageLike) {
    this.storage.sql.exec('PRAGMA foreign_keys = ON');
  }

  exec(sql: string): void {
    this.storage.sql.exec(sql);
  }

  run(sql: string, ...params: SqlParam[]): SqlRunResult {
    const cursor = this.storage.sql.exec(sql, ...params);
    const meta = this.storage.sql
      .exec<{ changes: number; lastInsertRowid: number }>(
        'SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid',
      )
      .toArray();
    const row = meta[0];
    return {
      changes:
        typeof cursor.rowsWritten === 'number'
          ? cursor.rowsWritten
          : Number(row?.changes ?? 0),
      lastInsertRowid: Number(row?.lastInsertRowid ?? 0),
    };
  }

  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T | undefined {
    const rows = this.storage.sql.exec<T>(sql, ...params).toArray();
    return rows[0];
  }

  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T[] {
    return this.storage.sql.exec<T>(sql, ...params).toArray();
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  close(): void {
    // Managed by Cloudflare Durable Object lifecycle
  }
}
