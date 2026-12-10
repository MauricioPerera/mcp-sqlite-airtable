export type SqlParam = string | number | bigint | Uint8Array | null;

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqlDriver {
  readonly driverName: 'node:sqlite' | 'durable-object';
  exec(sql: string): void;
  run(sql: string, ...params: SqlParam[]): SqlRunResult;
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T | undefined;
  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T[];
  readOnlyAll?<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    ...params: SqlParam[]
  ): T[];
  transaction<T>(fn: () => T): T;
  storageStats?(): {availableBytes:number};
  close(): void;
}
