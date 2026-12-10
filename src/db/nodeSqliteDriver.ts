import { mkdirSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDriver, SqlParam, SqlRunResult } from './sqlDriver.js';

export class NodeSqliteDriver implements SqlDriver {
  public readonly driverName = 'node:sqlite' as const;
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(public readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, ...params: SqlParam[]): SqlRunResult {
    const info = this.db
      .prepare(sql)
      .run(...(params as SQLInputValue[]));
    return {
      changes: Number(info.changes),
      lastInsertRowid: Number(info.lastInsertRowid),
    };
  }

  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T | undefined {
    return this.db
      .prepare(sql)
      .get(...(params as SQLInputValue[])) as T | undefined;
  }

  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T[] {
    return this.db
      .prepare(sql)
      .all(...(params as SQLInputValue[])) as unknown as T[];
  }

  readOnlyAll<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T[] {
    if (this.txDepth > 0) {
      return this.all<T>(sql, ...params);
    }
    this.db.exec('PRAGMA query_only = ON');
    try {
      return this.all<T>(sql, ...params);
    } finally {
      try {
        this.db.exec('PRAGMA query_only = OFF');
      } catch {
        // Ignore cleanup failure if connection is closing
      }
    }
  }

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT "_mcp_sp_${depth}"`);
    }
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT "_mcp_sp_${depth}"`);
      }
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT "_mcp_sp_${depth}"; RELEASE SAVEPOINT "_mcp_sp_${depth}"`);
        }
      } catch {
        // Ignore rollback failure if transaction was already closed
      }
      throw error;
    } finally {
      this.txDepth = depth;
    }
  }

  storageStats(): {availableBytes:number} {
    if(this.dbPath===':memory:')return {availableBytes:Number.MAX_SAFE_INTEGER};
    const stat=statfsSync(dirname(this.dbPath));return {availableBytes:Number(stat.bavail)*Number(stat.bsize)};
  }

  close(): void {
    this.db.close();
  }
}
