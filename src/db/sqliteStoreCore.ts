import { randomUUID } from 'node:crypto';
import {
  type ColumnDefinition,
  type CrudOperation,
  type DbEventRecord,
  type EventOccurrence,
  type EventSubscription,
  type FilterCondition,
  type MatchTarget,
  type OrderBy,
  type TableColumnInfo,
  type TableInfo,
  decodeCursor,
  encodeCursor,
} from '../types.js';
import type { SqlDriver, SqlParam } from './sqlDriver.js';
import {
  assertReadOnlySql,
  buildSqlWhere,
  isPragmaTableListQuery,
  quoteIdent,
  toPlainRow,
  toSqlValue,
  validateIdentifier,
} from './sqlSafety.js';
import { matchesEventSubscription, toEventOccurrence } from '../events/filterEngine.js';

export interface CreateSubscriptionInput {
  id?: string;
  name?: string;
  table: string;
  operations?: CrudOperation[];
  filters?: FilterCondition[];
  changedFields?: string[];
  matchTarget?: MatchTarget;
  webhookUrl?: string;
  webhookSecret?: string;
  ttlMs?: number;
  startFromSeq?: number;
}

export interface ReadRecordsOptions {
  filters?: FilterCondition[];
  columns?: string[];
  orderBy?: OrderBy[];
  limit?: number;
  offset?: number;
}

export interface UpdateRecordsOptions {
  id?: string | number;
  idColumn?: string;
  filters?: FilterCondition[];
  data: Record<string, unknown>;
  allowUpdateAll?: boolean;
}

export interface DeleteRecordsOptions {
  id?: string | number;
  idColumn?: string;
  filters?: FilterCondition[];
  allowDeleteAll?: boolean;
}

export interface PollEventsOptions {
  subscriptionId?: string;
  table?: string;
  operations?: CrudOperation[];
  filters?: FilterCondition[];
  changedFields?: string[];
  matchTarget?: MatchTarget;
  cursor?: string;
  limit?: number;
  ack?: boolean;
}

export interface SqliteStoreOptions {
  maxEvents?: number;
  maxAffectedRows?: number;
}

interface RawEventRow extends Record<string, unknown> {
  seq: number;
  event_id: string;
  table_name: string;
  operation: string;
  row_id: string;
  before_json: string | null;
  after_json: string | null;
  changed_fields_json: string;
  created_at: string;
}

interface RawSubscriptionRow extends Record<string, unknown> {
  id: string;
  name: string | null;
  table_name: string;
  operations_json: string;
  filters_json: string;
  changed_fields_json: string | null;
  match_target: string;
  webhook_url: string | null;
  webhook_secret: string | null;
  expires_at: string | null;
  last_seq: number;
  created_at: string;
  updated_at: string;
}

function valuesDiffer(a: unknown, b: unknown): boolean {
  if (a === b) return false;
  if (a === undefined && b === undefined) return false;
  return JSON.stringify(a) !== JSON.stringify(b);
}

export class SqliteStoreCore {
  protected readonly driver: SqlDriver;
  private readonly onEvent?: (event: DbEventRecord) => void;
  private readonly onSchemaChanged?: () => void;
  private readonly eventListeners = new Set<(event: DbEventRecord) => void>();
  private readonly schemaListeners = new Set<() => void>();
  private readonly maxEvents: number;
  private readonly maxAffectedRows: number;
  private txDepth = 0;
  private pendingEvents: DbEventRecord[] = [];
  private pendingSchemaChange = false;

  constructor(
    driver: SqlDriver,
    onEvent?: (event: DbEventRecord) => void,
    onSchemaChanged?: () => void,
    options?: SqliteStoreOptions,
  ) {
    this.driver = driver;
    this.onEvent = onEvent;
    this.onSchemaChanged = onSchemaChanged;
    this.maxEvents = Math.max(options?.maxEvents ?? 50_000, 100);
    this.maxAffectedRows = Math.max(options?.maxAffectedRows ?? 5_000, 1);
    this.initInternalTables();
  }

  getDriver(): SqlDriver {
    return this.driver;
  }

  addEventListener(listener: (event: DbEventRecord) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  addSchemaListener(listener: () => void): () => void {
    this.schemaListeners.add(listener);
    return () => {
      this.schemaListeners.delete(listener);
    };
  }

  notifySchemaChanged(): void {
    if (this.txDepth > 0) {
      this.pendingSchemaChange = true;
      return;
    }
    this.notifySchemaChangedNow();
  }

  private notifySchemaChangedNow(): void {
    this.onSchemaChanged?.();
    for (const listener of this.schemaListeners) {
      listener();
    }
  }

  private initInternalTables(): void {
    this.driver.exec(`
      CREATE TABLE IF NOT EXISTS "_mcp_events" (
        "seq" INTEGER PRIMARY KEY AUTOINCREMENT,
        "event_id" TEXT NOT NULL UNIQUE,
        "table_name" TEXT NOT NULL,
        "operation" TEXT NOT NULL CHECK ("operation" IN ('create', 'update', 'delete')),
        "row_id" TEXT NOT NULL,
        "before_json" TEXT,
        "after_json" TEXT,
        "changed_fields_json" TEXT NOT NULL DEFAULT '[]',
        "created_at" TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS "_mcp_events_table_seq_idx"
        ON "_mcp_events" ("table_name", "seq");

      CREATE INDEX IF NOT EXISTS "_mcp_events_op_seq_idx"
        ON "_mcp_events" ("operation", "seq");

      CREATE TABLE IF NOT EXISTS "_mcp_subscriptions" (
        "id" TEXT PRIMARY KEY,
        "name" TEXT,
        "table_name" TEXT NOT NULL,
        "operations_json" TEXT NOT NULL,
        "filters_json" TEXT NOT NULL,
        "changed_fields_json" TEXT,
        "match_target" TEXT NOT NULL DEFAULT 'any',
        "webhook_url" TEXT,
        "webhook_secret" TEXT,
        "expires_at" TEXT,
        "last_seq" INTEGER NOT NULL DEFAULT 0,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL
      );
    `);
  }

  withTransaction<T>(fn: () => T): T {
    const isOutermost = this.txDepth === 0;
    const savedEventLen = this.pendingEvents.length;
    const savedSchemaChange = this.pendingSchemaChange;
    this.txDepth++;
    let result: T;
    try {
      result = this.driver.transaction(fn);
    } catch (error) {
      this.pendingEvents.length = savedEventLen;
      this.pendingSchemaChange = savedSchemaChange;
      this.txDepth--;
      throw error;
    }
    this.txDepth--;

    if (isOutermost) {
      const eventsToEmit = this.pendingEvents.splice(0, this.pendingEvents.length);
      const shouldNotifySchema = this.pendingSchemaChange;
      this.pendingSchemaChange = false;

      if (shouldNotifySchema) {
        this.notifySchemaChangedNow();
      }
      if (eventsToEmit.length > 0) {
        this.maybePruneEvents(eventsToEmit.length);
        this.emitEvents(eventsToEmit);
      }
    }

    return result;
  }

  pruneEvents(maxRows = this.maxEvents): number {
    const keep = Math.max(maxRows, 1);
    const cutoff = this.driver.get<{ seq: number }>(
      `SELECT "seq" FROM "_mcp_events" ORDER BY "seq" DESC LIMIT 1 OFFSET ?`,
      keep - 1,
    );
    let deleted = 0;
    if (cutoff) {
      const info = this.driver.run(
        `DELETE FROM "_mcp_events" WHERE "seq" < ?`,
        cutoff.seq,
      );
      deleted = info.changes;
    }
    this.purgeExpiredSubscriptions();
    return deleted;
  }

  purgeExpiredSubscriptions(): number {
    const nowIso = new Date().toISOString();
    const info = this.driver.run(
      `DELETE FROM "_mcp_subscriptions" WHERE "expires_at" IS NOT NULL AND "expires_at" <= ?`,
      nowIso,
    );
    return info.changes;
  }

  private eventsSincePrune = 0;

  private maybePruneEvents(eventCount: number): void {
    if (eventCount <= 0) return;
    this.eventsSincePrune += eventCount;
    if (this.eventsSincePrune >= 100) {
      this.eventsSincePrune = 0;
      this.pruneEvents(this.maxEvents);
    }
  }

  private queueEvents(events: DbEventRecord[]): void {
    if (events.length === 0) {
      return;
    }
    if (this.txDepth > 0) {
      this.pendingEvents.push(...events);
      return;
    }
    this.maybePruneEvents(events.length);
    this.emitEvents(events);
  }

  private emitEvents(events: DbEventRecord[]): void {
    for (const event of events) {
      this.onEvent?.(event);
      for (const listener of this.eventListeners) {
        listener(event);
      }
    }
  }

  private insertEventRecord(
    table: string,
    operation: CrudOperation,
    rowId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
    changedFields: string[],
  ): DbEventRecord {
    const eventId = `evt_${randomUUID()}`;
    const timestamp = new Date().toISOString();
    const info = this.driver.run(
      `INSERT INTO "_mcp_events" (
        "event_id", "table_name", "operation", "row_id",
        "before_json", "after_json", "changed_fields_json", "created_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      eventId,
      table,
      operation,
      rowId,
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
      JSON.stringify(changedFields),
      timestamp,
    );
    const seq = Number(info.lastInsertRowid);
    return {
      seq,
      eventId,
      table,
      operation,
      rowId,
      before,
      after,
      changedFields,
      timestamp,
    };
  }

  private resolveRowId(
    row: Record<string, unknown> | null,
    primaryKey: string | null,
    fallback?: string | number | bigint,
  ): string {
    if (row && primaryKey && row[primaryKey] !== undefined && row[primaryKey] !== null) {
      return String(row[primaryKey]);
    }
    if (row && row.rowid !== undefined && row.rowid !== null) {
      return String(row.rowid);
    }
    if (fallback !== undefined) {
      return String(fallback);
    }
    return 'unknown';
  }

  private parseEventRow(raw: RawEventRow): DbEventRecord {
    return {
      seq: Number(raw.seq),
      eventId: raw.event_id,
      table: raw.table_name,
      operation: raw.operation as CrudOperation,
      rowId: raw.row_id,
      before: raw.before_json ? (JSON.parse(raw.before_json) as Record<string, unknown>) : null,
      after: raw.after_json ? (JSON.parse(raw.after_json) as Record<string, unknown>) : null,
      changedFields: JSON.parse(raw.changed_fields_json) as string[],
      timestamp: raw.created_at,
    };
  }

  private parseSubscriptionRow(raw: RawSubscriptionRow): EventSubscription {
    return {
      id: raw.id,
      name: raw.name ?? undefined,
      table: raw.table_name,
      operations: JSON.parse(raw.operations_json) as CrudOperation[],
      filters: JSON.parse(raw.filters_json) as FilterCondition[],
      changedFields: raw.changed_fields_json
        ? (JSON.parse(raw.changed_fields_json) as string[])
        : undefined,
      matchTarget: raw.match_target as MatchTarget,
      webhookUrl: raw.webhook_url ?? undefined,
      webhookSecret: raw.webhook_secret ?? undefined,
      expiresAt: raw.expires_at ?? undefined,
      lastSeq: Number(raw.last_seq),
      resourceUri: `sqlite://events/subscriptions/${raw.id}`,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  // =========================================================================
  // Schema Management
  // =========================================================================

  createTable(
    table: string,
    columns: ColumnDefinition[],
    ifNotExists = true,
  ): TableInfo {
    const safeTable = validateIdentifier(table);
    if (columns.length === 0) {
      throw new Error('At least one column definition is required.');
    }

    const colDefs = columns.map((col) => {
      const colName = quoteIdent(col.name);
      const parts = [colName, col.type];
      if (col.primaryKey) parts.push('PRIMARY KEY');
      if (col.autoIncrement) {
        if (col.type !== 'INTEGER' || !col.primaryKey) {
          throw new Error(
            `autoIncrement on column "${col.name}" requires type INTEGER and primaryKey: true.`,
          );
        }
        parts.push('AUTOINCREMENT');
      }
      if (col.notNull) parts.push('NOT NULL');
      if (col.unique) parts.push('UNIQUE');
      if (col.defaultValue !== undefined) {
        if (col.defaultValue === null) {
          parts.push('DEFAULT NULL');
        } else if (typeof col.defaultValue === 'number') {
          parts.push(`DEFAULT ${col.defaultValue}`);
        } else if (typeof col.defaultValue === 'boolean') {
          parts.push(`DEFAULT ${col.defaultValue ? 1 : 0}`);
        } else {
          parts.push(`DEFAULT '${col.defaultValue.replace(/'/g, "''")}'`);
        }
      }
      return parts.join(' ');
    });

    const sql = `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}"${safeTable}" (${colDefs.join(', ')})`;
    this.driver.exec(sql);
    this.notifySchemaChanged();
    return this.describeTable(safeTable);
  }

  listTables(): TableInfo[] {
    const rows = this.driver.all<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_mcp_%'
         AND name NOT LIKE '_cf_%'
         AND name NOT LIKE 'cf_agent%'
       ORDER BY name ASC`,
    );

    return rows.map((r) => this.describeTable(r.name));
  }

  describeTable(table: string): TableInfo {
    const safeTable = validateIdentifier(table);
    const exists = this.driver.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      safeTable,
    );

    if (!exists) {
      throw new Error(`Table "${safeTable}" does not exist.`);
    }

    const rawCols = this.driver.all<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
      pk: number;
    }>(`PRAGMA table_info("${safeTable}")`);

    const columns: TableColumnInfo[] = rawCols.map((c) => ({
      cid: Number(c.cid),
      name: c.name,
      type: c.type,
      notnull: Boolean(c.notnull),
      defaultValue: c.dflt_value,
      pk: Number(c.pk),
    }));

    const pkCol = columns.find((c) => c.pk > 0)?.name ?? null;
    const countRow = this.driver.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM "${safeTable}"`,
    );

    return {
      name: safeTable,
      primaryKey: pkCol,
      rowCount: Number(countRow?.count ?? 0),
      columns,
    };
  }

  dropTable(table: string, ifExists = true): { dropped: boolean; table: string } {
    const safeTable = validateIdentifier(table);
    const exists = this.driver.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      safeTable,
    );

    if (!exists) {
      if (!ifExists) {
        throw new Error(`Table "${safeTable}" does not exist.`);
      }
      return { dropped: false, table: safeTable };
    }

    this.driver.exec(`DROP TABLE "${safeTable}"`);
    this.notifySchemaChanged();
    return { dropped: true, table: safeTable };
  }

  // =========================================================================
  // CRUD Operations
  // =========================================================================

  createRecord(
    table: string,
    data: Record<string, unknown>,
  ): { row: Record<string, unknown>; event: DbEventRecord } {
    const info = this.describeTable(table);
    const allowedCols = new Set(info.columns.map((c) => c.name));
    const keys = Object.keys(data);

    for (const key of keys) {
      validateIdentifier(key);
      if (!allowedCols.has(key)) {
        throw new Error(`Column "${key}" does not exist on table "${info.name}".`);
      }
    }

    const result = this.withTransaction(() => {
      let lastRowid: number;
      if (keys.length === 0) {
        const res = this.driver.run(`INSERT INTO "${info.name}" DEFAULT VALUES`);
        lastRowid = res.lastInsertRowid;
      } else {
        const quotedCols = keys.map((k) => `"${k}"`).join(', ');
        const placeholders = keys.map(() => '?').join(', ');
        const values = keys.map((k) => toSqlValue(data[k]));
        const res = this.driver.run(
          `INSERT INTO "${info.name}" (${quotedCols}) VALUES (${placeholders})`,
          ...values,
        );
        lastRowid = res.lastInsertRowid;
      }

      const rawInserted = this.driver.get(
        `SELECT * FROM "${info.name}" WHERE rowid = ?`,
        lastRowid,
      );

      const inserted = toPlainRow(rawInserted) ?? { ...data };
      const rowId = this.resolveRowId(inserted, info.primaryKey, lastRowid);
      const event = this.insertEventRecord(
        info.name,
        'create',
        rowId,
        null,
        inserted,
        keys,
      );
      this.queueEvents([event]);
      return { row: inserted, event };
    });

    return result;
  }

  readRecords(
    table: string,
    options: ReadRecordsOptions = {},
  ): {
    rows: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
  } {
    const info = this.describeTable(table);
    const allowedCols = new Set(info.columns.map((c) => c.name));

    const selectCols =
      options.columns && options.columns.length > 0
        ? options.columns
            .map((c) => {
              const col = validateIdentifier(c);
              if (!allowedCols.has(col)) {
                throw new Error(`Column "${col}" does not exist on table "${info.name}".`);
              }
              return `"${col}"`;
            })
            .join(', ')
        : '*';

    const { clause, params } = buildSqlWhere(options.filters ?? [], allowedCols);

    let orderClause = '';
    if (options.orderBy && options.orderBy.length > 0) {
      const orderParts = options.orderBy.map((o) => {
        const col = validateIdentifier(o.column);
        if (!allowedCols.has(col)) {
          throw new Error(`Column "${col}" does not exist on table "${info.name}".`);
        }
        return `"${col}" ${o.direction === 'desc' ? 'DESC' : 'ASC'}`;
      });
      orderClause = `ORDER BY ${orderParts.join(', ')}`;
    }

    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const offset = Math.max(options.offset ?? 0, 0);

    const countRow = this.driver.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM "${info.name}" ${clause}`,
      ...params,
    );

    const rawRows = this.driver.all(
      `SELECT ${selectCols} FROM "${info.name}" ${clause} ${orderClause} LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    );

    return {
      rows: rawRows.map((r) => toPlainRow(r)!),
      total: Number(countRow?.total ?? 0),
      limit,
      offset,
    };
  }

  getRecord(
    table: string,
    id: string | number,
    idColumn?: string,
  ): Record<string, unknown> | null {
    const info = this.describeTable(table);
    const allowedCols = new Set(info.columns.map((c) => c.name));
    const targetCol = idColumn
      ? validateIdentifier(idColumn)
      : info.primaryKey ?? 'rowid';

    if (targetCol !== 'rowid' && !allowedCols.has(targetCol)) {
      throw new Error(`Column "${targetCol}" does not exist on table "${info.name}".`);
    }

    const raw = this.driver.get(
      `SELECT * FROM "${info.name}" WHERE "${targetCol}" = ? LIMIT 1`,
      toSqlValue(id),
    );

    return toPlainRow(raw);
  }

  updateRecords(
    table: string,
    options: UpdateRecordsOptions,
  ): {
    updatedCount: number;
    rows: Record<string, unknown>[];
    events: DbEventRecord[];
  } {
    const info = this.describeTable(table);
    const allowedCols = new Set(info.columns.map((c) => c.name));
    const updateKeys = Object.keys(options.data);
    if (updateKeys.length === 0) {
      throw new Error('Update data object must contain at least one column.');
    }

    for (const key of updateKeys) {
      validateIdentifier(key);
      if (!allowedCols.has(key)) {
        throw new Error(`Column "${key}" does not exist on table "${info.name}".`);
      }
    }

    const filters: FilterCondition[] = [...(options.filters ?? [])];
    if (options.id !== undefined) {
      const targetCol = options.idColumn
        ? validateIdentifier(options.idColumn)
        : info.primaryKey;
      if (!targetCol) {
        throw new Error(
          `Table "${info.name}" has no primary key; specify idColumn or filters.`,
        );
      }
      filters.unshift({ column: targetCol, operator: 'eq', value: options.id });
    }

    if (filters.length === 0 && !options.allowUpdateAll) {
      throw new Error(
        'Refusing to update all rows without id or filters. Set allowUpdateAll: true if intentional.',
      );
    }

    const { clause, params } = buildSqlWhere(filters, allowedCols);

    const result = this.withTransaction(() => {
      const beforeEntries = this.driver.all(
        `SELECT rowid AS __mcp_rowid__, * FROM "${info.name}" ${clause}`,
        ...params,
      );

      if (beforeEntries.length === 0) {
        return { updatedCount: 0, rows: [] as Record<string, unknown>[], events: [] as DbEventRecord[] };
      }

      if (beforeEntries.length > this.maxAffectedRows) {
        throw new Error(
          `Refusing to update ${beforeEntries.length} rows (exceeds maxAffectedRows limit of ${this.maxAffectedRows}). Use narrower filters.`,
        );
      }

      const setClause = updateKeys.map((k) => `"${k}" = ?`).join(', ');
      const setParams = updateKeys.map((k) => toSqlValue(options.data[k]));
      this.driver.run(
        `UPDATE "${info.name}" SET ${setClause} ${clause}`,
        ...setParams,
        ...params,
      );

      const updatedRows: Record<string, unknown>[] = [];
      const events: DbEventRecord[] = [];

      for (const rawBefore of beforeEntries) {
        const internalRowid = Number(rawBefore.__mcp_rowid__);
        const cleanBefore = toPlainRow(rawBefore)!;
        delete cleanBefore.__mcp_rowid__;

        const rawAfter = this.driver.get(
          `SELECT * FROM "${info.name}" WHERE rowid = ?`,
          internalRowid,
        );
        const cleanAfter = toPlainRow(rawAfter) ?? { ...cleanBefore };

        const changedFields = updateKeys.filter((k) =>
          valuesDiffer(cleanBefore[k], cleanAfter[k]),
        );
        const rowId = this.resolveRowId(cleanAfter, info.primaryKey, internalRowid);

        updatedRows.push(cleanAfter);
        events.push(
          this.insertEventRecord(
            info.name,
            'update',
            rowId,
            cleanBefore,
            cleanAfter,
            changedFields,
          ),
        );
      }

      this.queueEvents(events);
      return {
        updatedCount: updatedRows.length,
        rows: updatedRows,
        events,
      };
    });

    return result;
  }

  deleteRecords(
    table: string,
    options: DeleteRecordsOptions,
  ): {
    deletedCount: number;
    deletedRows: Record<string, unknown>[];
    events: DbEventRecord[];
  } {
    const info = this.describeTable(table);
    const allowedCols = new Set(info.columns.map((c) => c.name));

    const filters: FilterCondition[] = [...(options.filters ?? [])];
    if (options.id !== undefined) {
      const targetCol = options.idColumn
        ? validateIdentifier(options.idColumn)
        : info.primaryKey;
      if (!targetCol) {
        throw new Error(
          `Table "${info.name}" has no primary key; specify idColumn or filters.`,
        );
      }
      filters.unshift({ column: targetCol, operator: 'eq', value: options.id });
    }

    if (filters.length === 0 && !options.allowDeleteAll) {
      throw new Error(
        'Refusing to delete all rows without id or filters. Set allowDeleteAll: true if intentional.',
      );
    }

    const { clause, params } = buildSqlWhere(filters, allowedCols);

    const result = this.withTransaction(() => {
      const beforeEntries = this.driver.all(
        `SELECT rowid AS __mcp_rowid__, * FROM "${info.name}" ${clause}`,
        ...params,
      );

      if (beforeEntries.length === 0) {
        return {
          deletedCount: 0,
          deletedRows: [] as Record<string, unknown>[],
          events: [] as DbEventRecord[],
        };
      }

      if (beforeEntries.length > this.maxAffectedRows) {
        throw new Error(
          `Refusing to delete ${beforeEntries.length} rows (exceeds maxAffectedRows limit of ${this.maxAffectedRows}). Use narrower filters.`,
        );
      }

      this.driver.run(`DELETE FROM "${info.name}" ${clause}`, ...params);

      const deletedRows: Record<string, unknown>[] = [];
      const events: DbEventRecord[] = [];

      for (const rawBefore of beforeEntries) {
        const internalRowid = Number(rawBefore.__mcp_rowid__);
        const cleanBefore = toPlainRow(rawBefore)!;
        delete cleanBefore.__mcp_rowid__;

        const rowId = this.resolveRowId(cleanBefore, info.primaryKey, internalRowid);
        deletedRows.push(cleanBefore);
        events.push(
          this.insertEventRecord(
            info.name,
            'delete',
            rowId,
            cleanBefore,
            null,
            Object.keys(cleanBefore),
          ),
        );
      }

      this.queueEvents(events);
      return {
        deletedCount: deletedRows.length,
        deletedRows,
        events,
      };
    });

    return result;
  }

  queryReadOnly(
    sql: string,
    params: unknown[] = [],
  ): { rows: Record<string, unknown>[]; rowCount: number } {
    assertReadOnlySql(sql);
    const sqlParams: SqlParam[] = params.map((p) => toSqlValue(p));
    const rawRows = this.driver.readOnlyAll
      ? this.driver.readOnlyAll(sql, ...sqlParams)
      : this.driver.all(sql, ...sqlParams);
    let rows = rawRows.map((r) => toPlainRow(r)!);
    if (isPragmaTableListQuery(sql)) {
      rows = rows.filter((r) => {
        const name = typeof r.name === 'string' ? r.name.toLowerCase() : '';
        return (
          !name.startsWith('sqlite_') &&
          !name.startsWith('_mcp_') &&
          !name.startsWith('_cf_') &&
          !name.startsWith('cf_agent')
        );
      });
    }
    return { rows, rowCount: rows.length };
  }

  // =========================================================================
  // Subscriptions & Event Log
  // =========================================================================

  getLatestSeq(): number {
    const row = this.driver.get<{ seq: number }>(
      `SELECT COALESCE(MAX("seq"), 0) AS seq FROM "_mcp_events"`,
    );
    return Number(row?.seq ?? 0);
  }

  createSubscription(input: CreateSubscriptionInput): EventSubscription {
    if (input.table !== '*') {
      validateIdentifier(input.table);
    }
    if (input.changedFields) {
      for (const field of input.changedFields) {
        validateIdentifier(field);
      }
    }
    if (input.filters) {
      for (const f of input.filters) {
        validateIdentifier(f.column);
      }
    }

    const id = input.id ?? `sub_${randomUUID()}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt =
      input.ttlMs !== undefined
        ? new Date(now.getTime() + input.ttlMs).toISOString()
        : null;
    const operations: CrudOperation[] =
      input.operations && input.operations.length > 0
        ? input.operations
        : ['create', 'update', 'delete'];
    const filters = input.filters ?? [];
    const matchTarget: MatchTarget = input.matchTarget ?? 'any';
    const lastSeq = input.startFromSeq ?? this.getLatestSeq();

    const existing = this.getSubscription(id);
    if (existing) {
      this.driver.run(
        `UPDATE "_mcp_subscriptions"
         SET "name" = ?, "table_name" = ?, "operations_json" = ?, "filters_json" = ?,
             "changed_fields_json" = ?, "match_target" = ?, "webhook_url" = ?,
             "webhook_secret" = ?, "expires_at" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        input.name ?? existing.name ?? null,
        input.table,
        JSON.stringify(operations),
        JSON.stringify(filters),
        input.changedFields ? JSON.stringify(input.changedFields) : null,
        matchTarget,
        input.webhookUrl ?? existing.webhookUrl ?? null,
        input.webhookSecret ?? existing.webhookSecret ?? null,
        expiresAt,
        nowIso,
        id,
      );
    } else {
      this.driver.run(
        `INSERT INTO "_mcp_subscriptions" (
          "id", "name", "table_name", "operations_json", "filters_json",
          "changed_fields_json", "match_target", "webhook_url", "webhook_secret",
          "expires_at", "last_seq", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name ?? null,
        input.table,
        JSON.stringify(operations),
        JSON.stringify(filters),
        input.changedFields ? JSON.stringify(input.changedFields) : null,
        matchTarget,
        input.webhookUrl ?? null,
        input.webhookSecret ?? null,
        expiresAt,
        lastSeq,
        nowIso,
        nowIso,
      );
    }

    return this.getSubscription(id)!;
  }

  renewSubscription(id: string, ttlMs = 3600_000): EventSubscription | null {
    const existing = this.getSubscription(id);
    if (!existing) return null;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    this.driver.run(
      `UPDATE "_mcp_subscriptions" SET "expires_at" = ?, "updated_at" = ? WHERE "id" = ?`,
      expiresAt,
      now.toISOString(),
      id,
    );
    return this.getSubscription(id);
  }

  deleteSubscription(id: string): boolean {
    const info = this.driver.run(
      `DELETE FROM "_mcp_subscriptions" WHERE "id" = ?`,
      id,
    );
    return Number(info.changes) > 0;
  }

  getSubscription(id: string): EventSubscription | null {
    const row = this.driver.get<RawSubscriptionRow>(
      `SELECT * FROM "_mcp_subscriptions" WHERE "id" = ?`,
      id,
    );
    return row ? this.parseSubscriptionRow(row) : null;
  }

  listSubscriptions(includeExpired = false): EventSubscription[] {
    const rows = this.driver.all<RawSubscriptionRow>(
      `SELECT * FROM "_mcp_subscriptions" ORDER BY "created_at" ASC`,
    );
    const all = rows.map((r) => this.parseSubscriptionRow(r));
    if (includeExpired) return all;
    const nowMs = Date.now();
    return all.filter((sub) => {
      if (!sub.expiresAt) return true;
      const exp = Date.parse(sub.expiresAt);
      return Number.isNaN(exp) || exp > nowMs;
    });
  }

  pollEvents(options: PollEventsOptions = {}): {
    events: DbEventRecord[];
    occurrences: EventOccurrence[];
    cursor: string;
    hasMore: boolean;
    truncated: boolean;
  } {
    let filterSpec: Pick<
      EventSubscription,
      'table' | 'operations' | 'filters' | 'changedFields' | 'matchTarget' | 'expiresAt'
    >;
    let afterSeq = 0;

    if (options.subscriptionId) {
      const sub = this.getSubscription(options.subscriptionId);
      if (!sub) {
        throw new Error(`Subscription "${options.subscriptionId}" does not exist.`);
      }
      if (sub.expiresAt) {
        const exp = Date.parse(sub.expiresAt);
        if (!Number.isNaN(exp) && exp <= Date.now()) {
          this.deleteSubscription(sub.id);
          throw new Error(`Subscription "${options.subscriptionId}" has expired.`);
        }
      }
      filterSpec = {
        table: sub.table,
        operations: sub.operations,
        filters: sub.filters,
        changedFields: sub.changedFields,
        matchTarget: sub.matchTarget,
        expiresAt: undefined,
      };
      afterSeq =
        options.cursor !== undefined ? decodeCursor(options.cursor) : sub.lastSeq;
    } else {
      filterSpec = {
        table: options.table ?? '*',
        operations: options.operations ?? ['create', 'update', 'delete'],
        filters: options.filters ?? [],
        changedFields: options.changedFields,
        matchTarget: options.matchTarget ?? 'any',
        expiresAt: undefined,
      };
      afterSeq = options.cursor !== undefined ? decodeCursor(options.cursor) : 0;
    }

    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const matched: DbEventRecord[] = [];
    let scanSeq = afterSeq;
    let hasMore = false;
    let truncated = false;
    let scannedRows = 0;
    const MAX_SCAN_ROWS = 10_000;
    const batchSize = 200;

    const sql =
      filterSpec.table !== '*'
        ? `SELECT * FROM "_mcp_events" WHERE "seq" > ? AND "table_name" = ? ORDER BY "seq" ASC LIMIT ?`
        : `SELECT * FROM "_mcp_events" WHERE "seq" > ? ORDER BY "seq" ASC LIMIT ?`;

    while (true) {
      const rawBatch =
        filterSpec.table !== '*'
          ? this.driver.all<RawEventRow>(sql, scanSeq, filterSpec.table, batchSize)
          : this.driver.all<RawEventRow>(sql, scanSeq, batchSize);

      if (rawBatch.length === 0) {
        break;
      }

      for (const raw of rawBatch) {
        scanSeq = Number(raw.seq);
        scannedRows++;
        const parsed = this.parseEventRow(raw);
        if (matchesEventSubscription(filterSpec, parsed)) {
          if (matched.length < limit) {
            matched.push(parsed);
          } else {
            hasMore = true;
            break;
          }
        }
        if (scannedRows >= MAX_SCAN_ROWS) {
          truncated = rawBatch.length === batchSize;
          hasMore = truncated;
          break;
        }
      }

      if (hasMore || truncated || rawBatch.length < batchSize) {
        break;
      }
    }

    const latestReturnedSeq =
      matched.length > 0
        ? matched[matched.length - 1].seq
        : truncated
          ? scanSeq
          : afterSeq;

    if (options.subscriptionId && options.ack !== false && latestReturnedSeq > afterSeq) {
      this.driver.run(
        `UPDATE "_mcp_subscriptions" SET "last_seq" = ?, "updated_at" = ? WHERE "id" = ?`,
        latestReturnedSeq,
        new Date().toISOString(),
        options.subscriptionId,
      );
    }

    return {
      events: matched,
      occurrences: matched.map((e) => toEventOccurrence(e)),
      cursor: encodeCursor(latestReturnedSeq),
      hasMore,
      truncated,
    };
  }

  getRecentEvents(limit = 50): DbEventRecord[] {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.driver.all<RawEventRow>(
      `SELECT * FROM "_mcp_events" ORDER BY "seq" DESC LIMIT ?`,
      safeLimit,
    );
    return rows.map((r) => this.parseEventRow(r)).reverse();
  }

  close(): void {
    this.driver.close();
  }
}
