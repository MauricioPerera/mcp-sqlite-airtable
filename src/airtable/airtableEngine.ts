import { createHash, randomUUID } from 'node:crypto';
import {
  type DbEventRecord,
  type FilterCondition,
  type OrderBy,
} from '../types.js';
import type { SqlDriver } from '../db/sqlDriver.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import { toPlainRow, validateIdentifier } from '../db/sqlSafety.js';
import { matchesAllFilters } from '../events/filterEngine.js';
import type { EventHub } from '../events/eventHub.js';
import {
  fieldTypeToSqliteType,
  hydrateRecords,
  isVirtualField,
  parseCsv,
  serializeCsv,
  validateAndSerializeFieldValue,
  validateAndSerializeRecord,
} from './fieldEngine.js';
import {
  extractFormulaFieldRefs,
  renameFormulaFieldRef,
  validateFormula,
} from './formulaEngine.js';
import { AutomationEngine } from './automationEngine.js';
import type {
  AirtableAutomation,
  AirtableBase,
  AirtableComment,
  AirtableFieldDefinition,
  AirtableFieldInput,
  AirtableTable,
  AirtableView,
  AutomationAction,
  AutomationRun,
  AutomationTrigger,
  FieldOptions,
} from './types.js';

interface RawBaseRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface RawTableRow extends Record<string, unknown> {
  id: string;
  base_id: string;
  slug: string;
  physical_table: string;
  name: string;
  description: string | null;
  primary_field: string;
  created_at: string;
  updated_at: string;
}

interface RawFieldRow extends Record<string, unknown> {
  id: string;
  base_id: string;
  table_slug: string;
  name: string;
  type: string;
  required: number;
  is_unique: number;
  default_value_json: string | null;
  description: string | null;
  options_json: string;
  position: number;
  created_at: string;
  updated_at: string;
}

interface RawViewRow extends Record<string, unknown> {
  id: string;
  base_id: string;
  table_slug: string;
  name: string;
  type: string;
  filters_json: string;
  sorts_json: string;
  visible_fields_json: string | null;
  group_by: string | null;
  created_at: string;
  updated_at: string;
}

interface RawCommentRow extends Record<string, unknown> {
  id: string;
  base_id: string;
  table_slug: string;
  row_id: string;
  author: string;
  body: string;
  created_at: string;
}

const RESERVED_SYSTEM_COLUMNS = new Set(['id', 'created_at', 'updated_at']);

export class AirtableEngine {
  private readonly driver: SqlDriver;
  public readonly automations: AutomationEngine;
  private readonly unsubscribeStoreEvent: () => void;
  private automationSuppressionDepth = 0;

  constructor(
    private readonly store: SqliteStoreCore,
    private readonly hub: EventHub,
    private readonly onError?: (error: Error) => void,
  ) {
    this.driver = store.getDriver();
    this.initMetadataTables();
    this.ensureDefaultBase();

    this.automations = new AutomationEngine(
      this.driver,
      this.hub,
      {
        createRecord: (baseId, tableSlug, data) =>
          this.createRecord(baseId, tableSlug, data),
        updateRecord: (baseId, tableSlug, id, data) =>
          this.updateRecord(baseId, tableSlug, id, data),
        deleteRecord: (baseId, tableSlug, id) =>
          this.deleteRecord(baseId, tableSlug, id),
        addComment: (baseId, tableSlug, rowId, author, body) =>
          this.addComment(baseId, tableSlug, rowId, author, body),
      },
      onError,
    );

    this.unsubscribeStoreEvent = this.store.addEventListener((event) => {
      this.handleStoreEvent(event);
    });
  }

  dispose(): void {
    this.unsubscribeStoreEvent();
  }

  private initMetadataTables(): void {
    this.driver.exec(`
      CREATE TABLE IF NOT EXISTS "_mcp_bases" (
        "id" TEXT PRIMARY KEY,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_tables" (
        "id" TEXT PRIMARY KEY,
        "base_id" TEXT NOT NULL,
        "slug" TEXT NOT NULL,
        "physical_table" TEXT NOT NULL UNIQUE,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "primary_field" TEXT NOT NULL,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL,
        UNIQUE("base_id", "slug")
      );

      CREATE TABLE IF NOT EXISTS "_mcp_fields" (
        "id" TEXT PRIMARY KEY,
        "base_id" TEXT NOT NULL,
        "table_slug" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "type" TEXT NOT NULL,
        "required" INTEGER NOT NULL DEFAULT 0,
        "is_unique" INTEGER NOT NULL DEFAULT 0,
        "default_value_json" TEXT,
        "description" TEXT,
        "options_json" TEXT NOT NULL DEFAULT '{}',
        "position" INTEGER NOT NULL DEFAULT 0,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL,
        UNIQUE("base_id", "table_slug", "name")
      );

      CREATE TABLE IF NOT EXISTS "_mcp_views" (
        "id" TEXT PRIMARY KEY,
        "base_id" TEXT NOT NULL,
        "table_slug" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "type" TEXT NOT NULL DEFAULT 'grid',
        "filters_json" TEXT NOT NULL DEFAULT '[]',
        "sorts_json" TEXT NOT NULL DEFAULT '[]',
        "visible_fields_json" TEXT,
        "group_by" TEXT,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_automations" (
        "id" TEXT PRIMARY KEY,
        "base_id" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "enabled" INTEGER NOT NULL DEFAULT 1,
        "trigger_json" TEXT NOT NULL,
        "actions_json" TEXT NOT NULL,
        "max_depth" INTEGER NOT NULL DEFAULT 5,
        "created_at" TEXT NOT NULL,
        "updated_at" TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_automation_runs" (
        "id" TEXT PRIMARY KEY,
        "automation_id" TEXT NOT NULL,
        "event_id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "depth" INTEGER NOT NULL,
        "actions_executed" INTEGER NOT NULL DEFAULT 0,
        "error" TEXT,
        "details_json" TEXT,
        "executed_at" TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS "_mcp_automation_runs_auto_idx"
        ON "_mcp_automation_runs" ("automation_id", "executed_at");

      CREATE TABLE IF NOT EXISTS "_mcp_comments" (
        "id" TEXT PRIMARY KEY,
        "base_id" TEXT NOT NULL,
        "table_slug" TEXT NOT NULL,
        "row_id" TEXT NOT NULL,
        "author" TEXT NOT NULL,
        "body" TEXT NOT NULL,
        "created_at" TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS "_mcp_comments_row_idx"
        ON "_mcp_comments" ("base_id", "table_slug", "row_id", "created_at");
    `);
  }

  private ensureDefaultBase(): void {
    const existing = this.getBase('default');
    if (!existing) {
      const now = new Date().toISOString();
      this.driver.run(
        `INSERT INTO "_mcp_bases" ("id", "name", "description", "created_at", "updated_at")
         VALUES (?, ?, ?, ?, ?)`,
        'default',
        'Default Base',
        'Base predeterminada del workspace',
        now,
        now,
      );
    }
  }

  private resolvePhysicalTableName(baseId: string, slug: string): string {
    const safeBase = validateIdentifier(baseId);
    const safeSlug = validateIdentifier(slug);
    const physical = safeBase === 'default' ? safeSlug : `${safeBase}__${safeSlug}`;
    return validateIdentifier(physical);
  }

  private parseBaseRow(raw: RawBaseRow): AirtableBase {
    return {
      id: raw.id,
      name: raw.name,
      description: raw.description ?? undefined,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private parseFieldRow(raw: RawFieldRow): AirtableFieldDefinition {
    return {
      id: raw.id,
      baseId: raw.base_id,
      tableSlug: raw.table_slug,
      name: raw.name,
      type: raw.type as AirtableFieldDefinition['type'],
      required: Boolean(raw.required),
      unique: Boolean(raw.is_unique),
      defaultValue:
        raw.default_value_json !== null
          ? (JSON.parse(raw.default_value_json) as unknown)
          : undefined,
      description: raw.description ?? undefined,
      options: JSON.parse(raw.options_json) as FieldOptions,
      position: raw.position,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private parseViewRow(raw: RawViewRow): AirtableView {
    return {
      id: raw.id,
      baseId: raw.base_id,
      tableSlug: raw.table_slug,
      name: raw.name,
      type: raw.type as AirtableView['type'],
      filters: JSON.parse(raw.filters_json) as FilterCondition[],
      sorts: JSON.parse(raw.sorts_json) as OrderBy[],
      visibleFields: raw.visible_fields_json
        ? (JSON.parse(raw.visible_fields_json) as string[])
        : undefined,
      groupBy: raw.group_by ?? undefined,
      resourceUri: `sqlite://views/${raw.id}`,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private parseCommentRow(raw: RawCommentRow): AirtableComment {
    return {
      id: raw.id,
      baseId: raw.base_id,
      tableSlug: raw.table_slug,
      rowId: raw.row_id,
      author: raw.author,
      body: raw.body,
      createdAt: raw.created_at,
    };
  }

  /**
   * Executes a multi-step Airtable operation atomically inside SQLite,
   * deferring event and schema-change notifications until commit.
   */
  withTransaction<T>(fn: () => T): T {
    return this.store.withTransaction(fn);
  }

  /**
   * Temporarily suppresses reactive automation triggers (for bulk snapshot restores).
   */
  withAutomationsSuppressed<T>(fn: () => T): T {
    this.automationSuppressionDepth++;
    try {
      return fn();
    } finally {
      this.automationSuppressionDepth--;
    }
  }

  // =========================================================================
  // Bases
  // =========================================================================

  createBase(id: string, name: string, description?: string): AirtableBase {
    const safeId = validateIdentifier(id);
    if (this.getBase(safeId)) {
      throw new Error(`La base "${safeId}" ya existe.`);
    }
    const now = new Date().toISOString();
    this.driver.run(
      `INSERT INTO "_mcp_bases" ("id", "name", "description", "created_at", "updated_at")
       VALUES (?, ?, ?, ?, ?)`,
      safeId,
      name,
      description ?? null,
      now,
      now,
    );
    this.hub.notifyResourcesListChanged();
    return this.getBase(safeId)!;
  }

  getBase(id: string): AirtableBase | null {
    const row = this.driver.get<RawBaseRow>(
      `SELECT * FROM "_mcp_bases" WHERE "id" = ?`,
      id,
    );
    return row ? this.parseBaseRow(row) : null;
  }

  listBases(): AirtableBase[] {
    const rows = this.driver.all<RawBaseRow>(
      `SELECT * FROM "_mcp_bases" ORDER BY "created_at" ASC`,
    );
    return rows.map((r) => this.parseBaseRow(r));
  }

  deleteBase(id: string): { deleted: boolean; id: string } {
    if (id === 'default') {
      throw new Error('No se puede eliminar la base "default".');
    }
    const base = this.getBase(id);
    if (!base) {
      return { deleted: false, id };
    }
    this.store.withTransaction(() => {
      const tables = this.listTables(id);
      for (const t of tables) {
        this.store.dropTable(t.physicalTable, true);
      }
      this.driver.run(
        `DELETE FROM "_mcp_automation_runs"
         WHERE "automation_id" IN (SELECT "id" FROM "_mcp_automations" WHERE "base_id" = ?)`,
        id,
      );
      this.driver.run(`DELETE FROM "_mcp_fields" WHERE "base_id" = ?`, id);
      this.driver.run(`DELETE FROM "_mcp_views" WHERE "base_id" = ?`, id);
      this.driver.run(`DELETE FROM "_mcp_tables" WHERE "base_id" = ?`, id);
      this.driver.run(`DELETE FROM "_mcp_automations" WHERE "base_id" = ?`, id);
      this.driver.run(`DELETE FROM "_mcp_comments" WHERE "base_id" = ?`, id);
      if (this.hasUiPagesTable()) {
        this.driver.run(`DELETE FROM "_mcp_ui_pages" WHERE "base_id" = ?`, id);
      }
      this.driver.run(`DELETE FROM "_mcp_bases" WHERE "id" = ?`, id);
    });
    this.hub.notifyResourcesListChanged();
    return { deleted: true, id };
  }

  getBaseSchema(baseId = 'default'): {
    base: AirtableBase;
    tables: AirtableTable[];
    views: AirtableView[];
    automations: AirtableAutomation[];
  } {
    const base = this.getBase(baseId);
    if (!base) {
      throw new Error(`La base "${baseId}" no existe.`);
    }
    return {
      base,
      tables: this.listTables(baseId),
      views: this.listViews(baseId),
      automations: this.automations.listAutomations(baseId),
    };
  }

  // =========================================================================
  // Tables & Fields (Rich Schema & Evolution)
  // =========================================================================

  private hasUiPagesTable(): boolean {
    const row = this.driver.get<{ name: string }>(
      `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '_mcp_ui_pages'`,
    );
    return Boolean(row);
  }

  private cleanupUiPagesForField(
    baseId: string,
    tableSlug: string,
    oldFieldName: string,
    newFieldName: string | null,
    now: string,
  ): void {
    if (!this.hasUiPagesTable()) return;
    const rows = this.driver.all<{ id: string; config_json: string }>(
      `SELECT "id", "config_json" FROM "_mcp_ui_pages" WHERE "base_id" = ? AND "table_slug" = ?`,
      baseId,
      tableSlug,
    );
    for (const row of rows) {
      let cfg: Record<string, unknown>;
      try {
        cfg = JSON.parse(row.config_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      let mutated = false;
      if (Array.isArray(cfg.fields)) {
        const nextFields = newFieldName
          ? cfg.fields.map((f) => {
              if (f && typeof f === 'object' && (f as { name?: unknown }).name === oldFieldName) {
                mutated = true;
                return { ...(f as Record<string, unknown>), name: newFieldName };
              }
              return f;
            })
          : cfg.fields.filter((f) => {
              const keep = !(f && typeof f === 'object' && (f as { name?: unknown }).name === oldFieldName);
              if (!keep) mutated = true;
              return keep;
            });
        cfg.fields = nextFields;
      }
      if (cfg.hiddenDefaults && typeof cfg.hiddenDefaults === 'object' && !Array.isArray(cfg.hiddenDefaults)) {
        const hd = { ...(cfg.hiddenDefaults as Record<string, unknown>) };
        if (Object.prototype.hasOwnProperty.call(hd, oldFieldName)) {
          mutated = true;
          if (newFieldName) {
            hd[newFieldName] = hd[oldFieldName];
          }
          delete hd[oldFieldName];
          cfg.hiddenDefaults = hd;
        }
      }
      if (Array.isArray(cfg.visibleFields)) {
        const nextVisible = newFieldName
          ? cfg.visibleFields.map((v) => {
              if (v === oldFieldName) {
                mutated = true;
                return newFieldName;
              }
              return v;
            })
          : cfg.visibleFields.filter((v) => {
              if (v === oldFieldName) {
                mutated = true;
                return false;
              }
              return true;
            });
        cfg.visibleFields = nextVisible;
      }
      if (Array.isArray(cfg.forcedFilters)) {
        const nextFilters = newFieldName
          ? cfg.forcedFilters.map((f) => {
              if (f && typeof f === 'object' && (f as { column?: unknown }).column === oldFieldName) {
                mutated = true;
                return { ...(f as Record<string, unknown>), column: newFieldName };
              }
              return f;
            })
          : cfg.forcedFilters.filter((f) => {
              const keep = !(
                f &&
                typeof f === 'object' &&
                (f as { column?: unknown }).column === oldFieldName
              );
              if (!keep) mutated = true;
              return keep;
            });
        cfg.forcedFilters = nextFilters;
      }
      if (Array.isArray(cfg.sorts)) {
        const nextSorts = newFieldName
          ? cfg.sorts.map((s) => {
              if (s && typeof s === 'object' && (s as { column?: unknown }).column === oldFieldName) {
                mutated = true;
                return { ...(s as Record<string, unknown>), column: newFieldName };
              }
              return s;
            })
          : cfg.sorts.filter((s) => {
              const keep = !(
                s &&
                typeof s === 'object' &&
                (s as { column?: unknown }).column === oldFieldName
              );
              if (!keep) mutated = true;
              return keep;
            });
        cfg.sorts = nextSorts;
      }
      if (cfg.groupBy === oldFieldName) {
        mutated = true;
        if (newFieldName) {
          cfg.groupBy = newFieldName;
        } else {
          delete cfg.groupBy;
        }
      }
      if (mutated) {
        this.driver.run(
          `UPDATE "_mcp_ui_pages" SET "config_json" = ?, "updated_at" = ? WHERE "id" = ?`,
          JSON.stringify(cfg),
          now,
          row.id,
        );
      }
    }
  }

  private cleanupUiPagesForViewDelete(viewId: string, now: string): void {
    if (!this.hasUiPagesTable()) return;
    const rows = this.driver.all<{ id: string; config_json: string }>(
      `SELECT "id", "config_json" FROM "_mcp_ui_pages" WHERE "config_json" LIKE ?`,
      `%${viewId}%`,
    );
    for (const row of rows) {
      let cfg: Record<string, unknown>;
      try {
        cfg = JSON.parse(row.config_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (cfg.viewId !== viewId) continue;
      delete cfg.viewId;
      this.driver.run(
        `UPDATE "_mcp_ui_pages" SET "config_json" = ?, "updated_at" = ? WHERE "id" = ?`,
        JSON.stringify(cfg),
        now,
        row.id,
      );
    }
  }

  private cleanDanglingLinksToRecord(
    baseId: string,
    deletedTableSlug: string,
    deletedIdStr: string,
  ): void {
    const linkRows = this.driver.all<RawFieldRow>(
      `SELECT * FROM "_mcp_fields" WHERE "base_id" = ? AND "type" = 'link'`,
      baseId,
    );
    for (const rawField of linkRows) {
      let options: FieldOptions = {};
      try {
        options = JSON.parse(rawField.options_json || '{}') as FieldOptions;
      } catch {
        continue;
      }
      if (options.targetTable !== deletedTableSlug) continue;
      const sourceTableRow = this.driver.get<RawTableRow>(
        `SELECT * FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
        baseId,
        rawField.table_slug,
      );
      if (!sourceTableRow) continue;
      const fieldCol = validateIdentifier(rawField.name);
      const physical = sourceTableRow.physical_table;

      if (!options.multiple) {
        this.driver.run(
          `UPDATE "${physical}" SET "${fieldCol}" = NULL WHERE CAST("${fieldCol}" AS TEXT) = ?`,
          deletedIdStr,
        );
        continue;
      }

      const referencingRows = this.driver.all<{ id: string | number; val: unknown }>(
        `SELECT "id", "${fieldCol}" AS "val" FROM "${physical}" WHERE "${fieldCol}" IS NOT NULL`,
      );
      for (const r of referencingRows) {
        if (typeof r.val === 'string') {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(r.val);
          } catch {
            if (r.val === deletedIdStr) {
              this.driver.run(
                `UPDATE "${physical}" SET "${fieldCol}" = '[]' WHERE "id" = ?`,
                r.id,
              );
            }
            continue;
          }
          if (Array.isArray(parsed)) {
            const filtered = parsed.filter((item) => String(item) !== deletedIdStr);
            if (filtered.length !== parsed.length) {
              this.driver.run(
                `UPDATE "${physical}" SET "${fieldCol}" = ? WHERE "id" = ?`,
                JSON.stringify(filtered.map((item) => String(item))),
                r.id,
              );
            }
          }
        }
      }
    }
  }

  findTableByPhysicalName(
    physicalTable: string,
  ): { baseId: string; tableSlug: string; table: AirtableTable } | null {
    const row = this.driver.get<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "physical_table" = ?`,
      physicalTable,
    );
    if (!row) return null;
    return {
      baseId: row.base_id,
      tableSlug: row.slug,
      table: this.getTable(row.base_id, row.slug),
    };
  }

  deleteTable(
    baseId: string,
    tableSlug: string,
  ): { deleted: boolean; baseId: string; tableSlug: string } {
    const safeBase = validateIdentifier(baseId);
    const safeSlug = validateIdentifier(tableSlug);
    const row = this.driver.get<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
      safeBase,
      safeSlug,
    );
    if (!row) {
      return { deleted: false, baseId: safeBase, tableSlug: safeSlug };
    }

    const inboundLinks = this.driver.all<RawFieldRow>(
      `SELECT * FROM "_mcp_fields" WHERE "base_id" = ? AND "table_slug" != ? AND "type" = 'link'`,
      safeBase,
      safeSlug,
    );
    for (const f of inboundLinks) {
      let opts: FieldOptions = {};
      try {
        opts = JSON.parse(f.options_json || '{}') as FieldOptions;
      } catch {
        continue;
      }
      if (opts.targetTable === safeSlug) {
        throw new Error(
          `No se puede eliminar la tabla "${safeSlug}" porque el campo "${f.table_slug}.${f.name}" enlaza hacia ella.`,
        );
      }
    }

    this.store.withTransaction(() => {
      this.store.dropTable(row.physical_table, true);
      this.driver.run(
        `DELETE FROM "_mcp_fields" WHERE "base_id" = ? AND "table_slug" = ?`,
        safeBase,
        safeSlug,
      );
      this.driver.run(
        `DELETE FROM "_mcp_views" WHERE "base_id" = ? AND "table_slug" = ?`,
        safeBase,
        safeSlug,
      );
      this.driver.run(
        `DELETE FROM "_mcp_comments" WHERE "base_id" = ? AND "table_slug" = ?`,
        safeBase,
        safeSlug,
      );
      if (this.hasUiPagesTable()) {
        this.driver.run(
          `DELETE FROM "_mcp_ui_pages" WHERE "base_id" = ? AND "table_slug" = ?`,
          safeBase,
          safeSlug,
        );
      }
      this.driver.run(`DELETE FROM "_mcp_tables" WHERE "id" = ?`, row.id);
    });
    this.hub.notifyResourcesListChanged();
    return { deleted: true, baseId: safeBase, tableSlug: safeSlug };
  }

  private getRawTable(baseId: string, slug: string): RawTableRow {
    const row = this.driver.get<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
      baseId,
      slug,
    );
    if (!row) {
      throw new Error(`La tabla "${slug}" no existe en la base "${baseId}".`);
    }
    return row;
  }

  private listTableFields(baseId: string, tableSlug: string): AirtableFieldDefinition[] {
    const rows = this.driver.all<RawFieldRow>(
      `SELECT * FROM "_mcp_fields"
       WHERE "base_id" = ? AND "table_slug" = ?
       ORDER BY "position" ASC, "created_at" ASC`,
      baseId,
      tableSlug,
    );
    return rows.map((r) => this.parseFieldRow(r));
  }

  private buildAirtableTable(raw: RawTableRow): AirtableTable {
    const fields = this.listTableFields(raw.base_id, raw.slug);
    const physicalInfo = this.store.describeTable(raw.physical_table);
    return {
      id: raw.id,
      baseId: raw.base_id,
      slug: raw.slug,
      physicalTable: raw.physical_table,
      name: raw.name,
      description: raw.description ?? undefined,
      primaryField: raw.primary_field,
      fields,
      rowCount: physicalInfo.rowCount,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  listTables(baseId = 'default'): AirtableTable[] {
    const rows = this.driver.all<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "base_id" = ? ORDER BY "created_at" ASC`,
      baseId,
    );
    return rows.map((r) => this.buildAirtableTable(r));
  }

  getTable(baseId: string, tableSlug: string): AirtableTable {
    return this.buildAirtableTable(this.getRawTable(baseId, tableSlug));
  }

  private validateFieldDefinition(
    baseId: string,
    existingFields: AirtableFieldDefinition[],
    field: AirtableFieldInput,
  ): void {
    const safeName = validateIdentifier(field.name);
    if (RESERVED_SYSTEM_COLUMNS.has(safeName)) {
      throw new Error(`El nombre de campo "${safeName}" está reservado por el sistema.`);
    }

    const opts = field.options ?? {};
    if (field.type === 'link') {
      if (!opts.targetTable) {
        throw new Error(`El campo link "${safeName}" requiere options.targetTable.`);
      }
      this.getRawTable(baseId, opts.targetTable);
    }

    if (field.type === 'lookup' || field.type === 'rollup') {
      if (!opts.linkField) {
        throw new Error(`El campo ${field.type} "${safeName}" requiere options.linkField.`);
      }
      const linkDef = existingFields.find((f) => f.name === opts.linkField);
      if (!linkDef || linkDef.type !== 'link') {
        throw new Error(
          `El campo "${opts.linkField}" referido en "${safeName}" debe ser un campo de tipo "link".`,
        );
      }
      if (field.type === 'lookup' && !opts.targetField) {
        throw new Error(`El campo lookup "${safeName}" requiere options.targetField.`);
      }
      if (field.type === 'rollup') {
        if (!opts.aggregation) {
          throw new Error(`El campo rollup "${safeName}" requiere options.aggregation.`);
        }
        if (opts.aggregation !== 'count' && !opts.targetField) {
          throw new Error(
            `La agregación "${opts.aggregation}" en rollup "${safeName}" requiere options.targetField.`,
          );
        }
      }
    }

    if (field.type === 'formula') {
      if (!opts.expression) {
        throw new Error(`El campo formula "${safeName}" requiere options.expression.`);
      }
      validateFormula(opts.expression);
    }
  }

  private uniqueIndexName(physicalTable: string, fieldName: string): string {
    const hash = createHash('sha256')
      .update(`${physicalTable}:${fieldName}`)
      .digest('hex')
      .slice(0, 24);
    return validateIdentifier(`_idx_uniq_${hash}`, { allowInternal: true });
  }

  private createUniqueIndex(physicalTable: string, fieldName: string): void {
    const idxName = this.uniqueIndexName(physicalTable, fieldName);
    this.driver.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS "${idxName}" ON "${physicalTable}" ("${fieldName}") WHERE "${fieldName}" IS NOT NULL`,
    );
  }

  private dropUniqueIndex(physicalTable: string, fieldName: string): void {
    const hashedName = this.uniqueIndexName(physicalTable, fieldName);
    this.driver.exec(`DROP INDEX IF EXISTS "${hashedName}"`);
    const legacyCandidate = `_idx_uniq_${physicalTable}_${fieldName}`;
    if (legacyCandidate.length <= 64) {
      const legacyName = validateIdentifier(legacyCandidate, { allowInternal: true });
      this.driver.exec(`DROP INDEX IF EXISTS "${legacyName}"`);
    }
  }

  createTable(input: {
    baseId?: string;
    slug: string;
    name?: string;
    description?: string;
    primaryField?: string;
    fields: AirtableFieldInput[];
  }): AirtableTable {
    const baseId = validateIdentifier(input.baseId ?? 'default');
    if (!this.getBase(baseId)) {
      throw new Error(`La base "${baseId}" no existe.`);
    }
    const slug = validateIdentifier(input.slug);
    const physicalTable = this.resolvePhysicalTableName(baseId, slug);

    const existing = this.driver.get(
      `SELECT id FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
      baseId,
      slug,
    );
    if (existing) {
      throw new Error(`La tabla "${slug}" ya existe en la base "${baseId}".`);
    }

    const physicalFieldsInput: AirtableFieldInput[] = [];
    const virtualFieldsInput: AirtableFieldInput[] = [];
    const seenFieldNames = new Set<string>();
    for (const f of input.fields) {
      const safeFieldName = validateIdentifier(f.name);
      if (seenFieldNames.has(safeFieldName)) {
        throw new Error(`El campo "${safeFieldName}" está duplicado en createTable.`);
      }
      seenFieldNames.add(safeFieldName);
      if (isVirtualField(f.type)) {
        virtualFieldsInput.push(f);
      } else {
        physicalFieldsInput.push(f);
      }
    }

    const orderedInputs = [...physicalFieldsInput, ...virtualFieldsInput];
    const now = new Date().toISOString();
    const plannedFields: AirtableFieldDefinition[] = [];
    for (let idx = 0; idx < orderedInputs.length; idx++) {
      const f = orderedInputs[idx];
      this.validateFieldDefinition(baseId, plannedFields, f);
      plannedFields.push({
        id: `fld_${randomUUID()}`,
        baseId,
        tableSlug: slug,
        name: f.name,
        type: f.type,
        required: Boolean(f.required),
        unique: Boolean(f.unique),
        defaultValue: f.defaultValue,
        description: f.description,
        options: f.options ?? {},
        position: idx,
        createdAt: now,
        updatedAt: now,
      });
    }

    const columns = [
      { name: 'id', type: 'INTEGER' as const, primaryKey: true, autoIncrement: true },
      { name: 'created_at', type: 'TEXT' as const, notNull: true },
      { name: 'updated_at', type: 'TEXT' as const, notNull: true },
      ...physicalFieldsInput.map((f) => ({
        name: f.name,
        type: fieldTypeToSqliteType(f.type),
      })),
    ];

    const tableId = `tbl_${randomUUID()}`;
    const primaryField = input.primaryField ?? input.fields[0]?.name ?? 'id';

    this.store.withTransaction(() => {
      this.store.createTable(physicalTable, columns, false);

      this.driver.run(
        `INSERT INTO "_mcp_tables" (
          "id", "base_id", "slug", "physical_table", "name",
          "description", "primary_field", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        tableId,
        baseId,
        slug,
        physicalTable,
        input.name ?? slug,
        input.description ?? null,
        primaryField,
        now,
        now,
      );

      for (const f of plannedFields) {
        this.driver.run(
          `INSERT INTO "_mcp_fields" (
            "id", "base_id", "table_slug", "name", "type", "required",
            "is_unique", "default_value_json", "description", "options_json",
            "position", "created_at", "updated_at"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          f.id,
          baseId,
          slug,
          f.name,
          f.type,
          f.required ? 1 : 0,
          f.unique ? 1 : 0,
          f.defaultValue !== undefined ? JSON.stringify(f.defaultValue) : null,
          f.description ?? null,
          JSON.stringify(f.options),
          f.position,
          now,
          now,
        );
        if (f.unique && !isVirtualField(f.type)) {
          this.createUniqueIndex(physicalTable, f.name);
        }
      }
    });

    this.hub.notifyResourcesListChanged();
    return this.getTable(baseId, slug);
  }

  addField(
    baseId: string,
    tableSlug: string,
    field: AirtableFieldInput,
  ): AirtableTable {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const existingFields = this.listTableFields(baseId, tableSlug);

    if (existingFields.some((f) => f.name === field.name)) {
      throw new Error(`El campo "${field.name}" ya existe en "${tableSlug}".`);
    }

    this.validateFieldDefinition(baseId, existingFields, field);

    const now = new Date().toISOString();
    const fieldId = `fld_${randomUUID()}`;
    const nextPos =
      existingFields.length > 0
        ? Math.max(...existingFields.map((f) => f.position)) + 1
        : 0;

    this.store.withTransaction(() => {
      if (!isVirtualField(field.type)) {
        const sqlType = fieldTypeToSqliteType(field.type);
        this.driver.exec(
          `ALTER TABLE "${rawTable.physical_table}" ADD COLUMN "${field.name}" ${sqlType}`,
        );
        if (field.unique) {
          this.createUniqueIndex(rawTable.physical_table, field.name);
        }
      }

      this.driver.run(
        `INSERT INTO "_mcp_fields" (
          "id", "base_id", "table_slug", "name", "type", "required",
          "is_unique", "default_value_json", "description", "options_json",
          "position", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fieldId,
        baseId,
        tableSlug,
        field.name,
        field.type,
        field.required ? 1 : 0,
        field.unique ? 1 : 0,
        field.defaultValue !== undefined ? JSON.stringify(field.defaultValue) : null,
        field.description ?? null,
        JSON.stringify(field.options ?? {}),
        nextPos,
        now,
        now,
      );

      this.driver.run(
        `UPDATE "_mcp_tables" SET "updated_at" = ? WHERE "id" = ?`,
        now,
        rawTable.id,
      );
    });

    this.hub.notifyResourcesListChanged();
    return this.getTable(baseId, tableSlug);
  }

  updateField(
    baseId: string,
    tableSlug: string,
    fieldName: string,
    updates: {
      newName?: string;
      required?: boolean;
      unique?: boolean;
      defaultValue?: unknown;
      description?: string;
      options?: FieldOptions;
    },
  ): AirtableTable {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const fields = this.listTableFields(baseId, tableSlug);
    const target = fields.find((f) => f.name === fieldName);
    if (!target) {
      throw new Error(`El campo "${fieldName}" no existe en "${tableSlug}".`);
    }

    const mergedOptions: FieldOptions = updates.options
      ? { ...target.options, ...updates.options }
      : target.options;

    const nextName = updates.newName ? validateIdentifier(updates.newName) : target.name;
    if (nextName !== target.name) {
      if (RESERVED_SYSTEM_COLUMNS.has(nextName)) {
        throw new Error(`El nombre "${nextName}" está reservado por el sistema.`);
      }
      if (fields.some((f) => f.name === nextName)) {
        throw new Error(`Ya existe un campo llamado "${nextName}" en "${tableSlug}".`);
      }
    }

    this.validateFieldDefinition(
      baseId,
      fields.filter((f) => f.name !== fieldName),
      {
        name: nextName,
        type: target.type,
        required: updates.required ?? target.required,
        unique: updates.unique ?? target.unique,
        defaultValue:
          updates.defaultValue !== undefined ? updates.defaultValue : target.defaultValue,
        description: updates.description ?? target.description,
        options: mergedOptions,
      },
    );

    const now = new Date().toISOString();
    this.store.withTransaction(() => {
      if (nextName !== target.name) {
        if (!isVirtualField(target.type)) {
          if (target.unique) {
            this.dropUniqueIndex(rawTable.physical_table, target.name);
          }
          this.driver.exec(
            `ALTER TABLE "${rawTable.physical_table}" RENAME COLUMN "${target.name}" TO "${nextName}"`,
          );
          if (updates.unique ?? target.unique) {
            this.createUniqueIndex(rawTable.physical_table, nextName);
          }
        }
        if (rawTable.primary_field === target.name) {
          this.driver.run(
            `UPDATE "_mcp_tables" SET "primary_field" = ?, "updated_at" = ? WHERE "id" = ?`,
            nextName,
            now,
            rawTable.id,
          );
        }
        // Cascade rename to dependent views of this table
        for (const view of this.listViews(baseId, tableSlug)) {
          const nextFilters = view.filters.map((f) =>
            f.column === target.name ? { ...f, column: nextName } : f,
          );
          const nextSorts = view.sorts.map((s) =>
            s.column === target.name ? { ...s, column: nextName } : s,
          );
          const nextVisible = view.visibleFields?.map((v) =>
            v === target.name ? nextName : v,
          );
          const nextGroupBy =
            view.groupBy === target.name ? nextName : view.groupBy;
          this.driver.run(
            `UPDATE "_mcp_views"
             SET "filters_json" = ?, "sorts_json" = ?, "visible_fields_json" = ?, "group_by" = ?, "updated_at" = ?
             WHERE "id" = ?`,
            JSON.stringify(nextFilters),
            JSON.stringify(nextSorts),
            nextVisible ? JSON.stringify(nextVisible) : null,
            nextGroupBy ?? null,
            now,
            view.id,
          );
        }
        // Cascade rename to dependent formula / lookup / rollup fields in this table
        for (const sibling of fields) {
          if (sibling.name === target.name) continue;
          let changed = false;
          const nextSiblingOpts: FieldOptions = { ...sibling.options };
          if (
            (sibling.type === 'lookup' || sibling.type === 'rollup') &&
            sibling.options.linkField === target.name
          ) {
            nextSiblingOpts.linkField = nextName;
            changed = true;
          }
          if (sibling.type === 'formula' && sibling.options.expression) {
            const refs = extractFormulaFieldRefs(sibling.options.expression);
            if (refs.has(target.name)) {
              nextSiblingOpts.expression = renameFormulaFieldRef(
                sibling.options.expression,
                target.name,
                nextName,
              );
              changed = true;
            }
          }
          if (changed) {
            this.driver.run(
              `UPDATE "_mcp_fields" SET "options_json" = ?, "updated_at" = ? WHERE "id" = ?`,
              JSON.stringify(nextSiblingOpts),
              now,
              sibling.id,
            );
          }
        }
        // Cascade rename to cross-table lookup/rollup fields targeting this table+field
        for (const dep of this.findCrossTableDependentFields(baseId, tableSlug, target.name)) {
          const nextOtherOpts: FieldOptions = {
            ...dep.field.options,
            targetField: nextName,
          };
          this.driver.run(
            `UPDATE "_mcp_fields" SET "options_json" = ?, "updated_at" = ? WHERE "id" = ?`,
            JSON.stringify(nextOtherOpts),
            now,
            dep.field.id,
          );
        }
        this.cleanupUiPagesForField(baseId, tableSlug, target.name, nextName, now);
      } else if (!isVirtualField(target.type) && updates.unique !== undefined && updates.unique !== target.unique) {
        if (updates.unique) {
          this.createUniqueIndex(rawTable.physical_table, nextName);
        } else {
          this.dropUniqueIndex(rawTable.physical_table, nextName);
        }
      }

      this.driver.run(
        `UPDATE "_mcp_fields"
         SET "name" = ?, "required" = ?, "is_unique" = ?,
             "default_value_json" = ?, "description" = ?,
             "options_json" = ?, "updated_at" = ?
         WHERE "id" = ?`,
        nextName,
        (updates.required ?? target.required) ? 1 : 0,
        (updates.unique ?? target.unique) ? 1 : 0,
        updates.defaultValue !== undefined
          ? JSON.stringify(updates.defaultValue)
          : target.defaultValue !== undefined
            ? JSON.stringify(target.defaultValue)
            : null,
        updates.description ?? target.description ?? null,
        JSON.stringify(mergedOptions),
        now,
        target.id,
      );
    });

    this.hub.notifyResourcesListChanged();
    return this.getTable(baseId, tableSlug);
  }

  private findCrossTableDependentFields(
    baseId: string,
    targetTableSlug: string,
    targetFieldName: string,
  ): Array<{ tableSlug: string; field: AirtableFieldDefinition }> {
    const tables = this.driver.all<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "base_id" = ?`,
      baseId,
    );
    const result: Array<{ tableSlug: string; field: AirtableFieldDefinition }> = [];
    for (const otherTable of tables) {
      if (otherTable.slug === targetTableSlug) continue;
      const otherFields = this.listTableFields(baseId, otherTable.slug);
      const linkNamesToTarget = new Set(
        otherFields
          .filter((f) => f.type === 'link' && f.options.targetTable === targetTableSlug)
          .map((f) => f.name),
      );
      if (linkNamesToTarget.size === 0) continue;
      for (const otherField of otherFields) {
        if (
          (otherField.type === 'lookup' || otherField.type === 'rollup') &&
          otherField.options.linkField &&
          linkNamesToTarget.has(otherField.options.linkField) &&
          otherField.options.targetField === targetFieldName
        ) {
          result.push({ tableSlug: otherTable.slug, field: otherField });
        }
      }
    }
    return result;
  }

  deleteField(baseId: string, tableSlug: string, fieldName: string): AirtableTable {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const fields = this.listTableFields(baseId, tableSlug);
    const target = fields.find((f) => f.name === fieldName);
    if (!target) {
      throw new Error(`El campo "${fieldName}" no existe en "${tableSlug}".`);
    }

    if (rawTable.primary_field === target.name) {
      throw new Error(
        `No se puede eliminar el campo primario "${target.name}" de "${tableSlug}".`,
      );
    }

    // Prevent leaving orphaned lookup/rollup/formula fields pointing to this field
    for (const f of fields) {
      if (f.name === target.name) continue;
      if ((f.type === 'lookup' || f.type === 'rollup') && f.options.linkField === target.name) {
        throw new Error(
          `No se puede eliminar "${target.name}" porque el campo calculado "${f.name}" depende de él.`,
        );
      }
      if (
        f.type === 'formula' &&
        f.options.expression &&
        extractFormulaFieldRefs(f.options.expression).has(target.name)
      ) {
        throw new Error(
          `No se puede eliminar "${target.name}" porque la fórmula "${f.name}" lo referencia.`,
        );
      }
    }
    const crossDeps = this.findCrossTableDependentFields(baseId, tableSlug, target.name);
    if (crossDeps.length > 0) {
      throw new Error(
        `No se puede eliminar "${target.name}" porque "${crossDeps[0].tableSlug}.${crossDeps[0].field.name}" lo referencia.`,
      );
    }

    const now = new Date().toISOString();
    this.store.withTransaction(() => {
      if (!isVirtualField(target.type)) {
        if (target.unique) {
          this.dropUniqueIndex(rawTable.physical_table, target.name);
        }
        this.driver.exec(
          `ALTER TABLE "${rawTable.physical_table}" DROP COLUMN "${target.name}"`,
        );
      }

      this.driver.run(`DELETE FROM "_mcp_fields" WHERE "id" = ?`, target.id);

      // Remove field references from views of this table
      for (const view of this.listViews(baseId, tableSlug)) {
        const nextFilters = view.filters.filter((f) => f.column !== target.name);
        const nextSorts = view.sorts.filter((s) => s.column !== target.name);
        const nextVisible = view.visibleFields
          ? view.visibleFields.filter((v) => v !== target.name)
          : null;
        const nextGroupBy = view.groupBy === target.name ? null : (view.groupBy ?? null);
        this.driver.run(
          `UPDATE "_mcp_views"
           SET "filters_json" = ?, "sorts_json" = ?, "visible_fields_json" = ?, "group_by" = ?, "updated_at" = ?
           WHERE "id" = ?`,
          JSON.stringify(nextFilters),
          JSON.stringify(nextSorts),
          nextVisible ? JSON.stringify(nextVisible) : null,
          nextGroupBy,
          now,
          view.id,
        );
      }
      this.cleanupUiPagesForField(baseId, tableSlug, target.name, null, now);
    });

    this.hub.notifyResourcesListChanged();
    return this.getTable(baseId, tableSlug);
  }

  // =========================================================================
  // Records (Rich Validation, Hydration, Batch, Upsert, Search, CSV/JSON)
  // =========================================================================

  private makeLinkExistsChecker(baseId: string) {
    return (targetSlug: string, id: string): boolean => {
      const targetTable = this.getRawTable(baseId, targetSlug);
      return this.store.getRecord(targetTable.physical_table, id, 'id') !== null;
    };
  }

  private makeLinkedRowFetcher(baseId: string) {
    return (targetSlug: string, ids: string[]): Map<string, Record<string, unknown>> => {
      const out = new Map<string, Record<string, unknown>>();
      if (ids.length === 0) return out;
      const targetRaw = this.getRawTable(baseId, targetSlug);
      const targetFields = this.listTableFields(baseId, targetSlug);
      const placeholders = ids.map(() => '?').join(', ');
      const rawRows = this.driver.all(
        `SELECT * FROM "${targetRaw.physical_table}" WHERE CAST("id" AS TEXT) IN (${placeholders})`,
        ...ids,
      );
      const plain = rawRows.map((r) => toPlainRow(r)!);
      // Hydrate physical fields of linked rows without recursive link expansion
      const hydrated = hydrateRecords(plain, targetFields, { expandLinks: false });
      for (const row of hydrated) {
        out.set(String(row.id), row);
      }
      return out;
    };
  }

  getLinkTargetTables(baseId: string, tableSlug: string): string[] {
    const fields = this.listTableFields(baseId, tableSlug);
    const targets = new Set<string>();
    for (const f of fields) {
      if (f.type === 'link' && f.options.targetTable) {
        targets.add(f.options.targetTable);
      }
    }
    return [...targets];
  }

  private hydrateTableRows(
    baseId: string,
    tableSlug: string,
    rows: Record<string, unknown>[],
    expandLinks = false,
  ): Record<string, unknown>[] {
    const fields = this.listTableFields(baseId, tableSlug);
    return hydrateRecords(rows, fields, {
      fetchLinkedRows: this.makeLinkedRowFetcher(baseId),
      expandLinks,
    });
  }

  createRecord(
    baseId: string,
    tableSlug: string,
    data: Record<string, unknown>,
    options?: { expandLinks?: boolean },
  ): { row: Record<string, unknown>; event: DbEventRecord } {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const fields = this.listTableFields(baseId, tableSlug);
    const serialized = validateAndSerializeRecord(fields, data, {
      mode: 'create',
      lookupTargetExists: this.makeLinkExistsChecker(baseId),
    });
    const now = new Date().toISOString();
    const res = this.store.createRecord(rawTable.physical_table, {
      ...serialized,
      created_at: now,
      updated_at: now,
    });
    const [hydrated] = this.hydrateTableRows(
      baseId,
      tableSlug,
      [res.row],
      options?.expandLinks,
    );
    return { row: hydrated, event: res.event };
  }

  readRecords(
    baseId: string,
    tableSlug: string,
    options: {
      filters?: FilterCondition[];
      sorts?: OrderBy[];
      visibleFields?: string[];
      limit?: number;
      offset?: number;
      expandLinks?: boolean;
    } = {},
  ): {
    rows: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
  } {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const fields = this.listTableFields(baseId, tableSlug);
    const fieldMap = new Map(fields.map((f) => [f.name, f]));

    const filters = options.filters ?? [];
    const sorts = options.sorts ?? [];
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const offset = Math.max(options.offset ?? 0, 0);

    const needsMemoryEval =
      filters.some((f) => {
        const def = fieldMap.get(f.column);
        return def && (isVirtualField(def.type) || def.type === 'multi_select');
      }) ||
      sorts.some((s) => {
        const def = fieldMap.get(s.column);
        return def && isVirtualField(def.type);
      });

    let total: number;
    let hydrated: Record<string, unknown>[];

    if (!needsMemoryEval) {
      const sqlResult = this.store.readRecords(rawTable.physical_table, {
        filters,
        orderBy: sorts,
        limit,
        offset,
      });
      total = sqlResult.total;
      hydrated = this.hydrateTableRows(
        baseId,
        tableSlug,
        sqlResult.rows,
        options.expandLinks,
      );
    } else {
      const MAX_MEMORY_EVAL_ROWS = 10_000;
      const allRaw = this.driver.all(
        `SELECT * FROM "${rawTable.physical_table}" LIMIT ?`,
        MAX_MEMORY_EVAL_ROWS + 1,
      );
      if (allRaw.length > MAX_MEMORY_EVAL_ROWS) {
        throw new Error(
          `La tabla "${tableSlug}" excede ${MAX_MEMORY_EVAL_ROWS} registros para filtrar/ordenar por campos virtuales en memoria. Filtra primero por columnas físicas indexadas.`,
        );
      }
      const allPlain = allRaw.map((r) => toPlainRow(r)!);
      let allHydrated = this.hydrateTableRows(
        baseId,
        tableSlug,
        allPlain,
        options.expandLinks,
      );
      if (filters.length > 0) {
        allHydrated = allHydrated.filter((r) => matchesAllFilters(r, filters));
      }
      if (sorts.length > 0) {
        allHydrated.sort((a, b) => {
          for (const s of sorts) {
            const va = a[s.column];
            const vb = b[s.column];
            if (va === vb) continue;
            if (va === null || va === undefined) return s.direction === 'asc' ? -1 : 1;
            if (vb === null || vb === undefined) return s.direction === 'asc' ? 1 : -1;
            const cmp = va < vb ? -1 : 1;
            return s.direction === 'asc' ? cmp : -cmp;
          }
          return 0;
        });
      }
      total = allHydrated.length;
      hydrated = allHydrated.slice(offset, offset + limit);
    }

    if (options.visibleFields && options.visibleFields.length > 0) {
      const keep = new Set(['id', ...options.visibleFields]);
      if (options.expandLinks) {
        for (const f of options.visibleFields) {
          keep.add(`${f}_expanded`);
        }
      }
      hydrated = hydrated.map((row) => {
        const projected: Record<string, unknown> = {};
        for (const key of Object.keys(row)) {
          if (keep.has(key)) projected[key] = row[key];
        }
        return projected;
      });
    }

    return { rows: hydrated, total, limit, offset };
  }

  getRecord(
    baseId: string,
    tableSlug: string,
    id: string | number,
    options?: { expandLinks?: boolean },
  ): Record<string, unknown> | null {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const raw = this.store.getRecord(rawTable.physical_table, id, 'id');
    if (!raw) return null;
    const [hydrated] = this.hydrateTableRows(
      baseId,
      tableSlug,
      [raw],
      options?.expandLinks,
    );
    return hydrated;
  }

  updateRecord(
    baseId: string,
    tableSlug: string,
    id: string | number,
    data: Record<string, unknown>,
    options?: { expandLinks?: boolean },
  ): { row: Record<string, unknown>; event: DbEventRecord } {
    const rawTable = this.getRawTable(baseId, tableSlug);
    const fields = this.listTableFields(baseId, tableSlug);
    const serialized = validateAndSerializeRecord(fields, data, {
      mode: 'update',
      lookupTargetExists: this.makeLinkExistsChecker(baseId),
    });
    const res = this.store.updateRecords(rawTable.physical_table, {
      id,
      idColumn: 'id',
      data: {
        ...serialized,
        updated_at: new Date().toISOString(),
      },
    });
    if (res.updatedCount === 0) {
      throw new Error(`No existe el registro "${id}" en "${tableSlug}".`);
    }
    const [hydrated] = this.hydrateTableRows(
      baseId,
      tableSlug,
      res.rows,
      options?.expandLinks,
    );
    return { row: hydrated, event: res.events[0] };
  }

  deleteRecord(
    baseId: string,
    tableSlug: string,
    id: string | number,
  ): { deleted: boolean; row: Record<string, unknown> | null } {
    const rawTable = this.getRawTable(baseId, tableSlug);
    return this.store.withTransaction(() => {
      const res = this.store.deleteRecords(rawTable.physical_table, {
        id,
        idColumn: 'id',
      });
      if (res.deletedCount > 0) {
        const deletedIdStr = String(id);
        this.driver.run(
          `DELETE FROM "_mcp_comments" WHERE "base_id" = ? AND "table_slug" = ? AND "row_id" = ?`,
          baseId,
          tableSlug,
          deletedIdStr,
        );
        this.cleanDanglingLinksToRecord(baseId, tableSlug, deletedIdStr);
      }
      const hydrated =
        res.deletedRows.length > 0
          ? this.hydrateTableRows(baseId, tableSlug, res.deletedRows)[0]
          : null;
      return {
        deleted: res.deletedCount > 0,
        row: hydrated,
      };
    });
  }

  upsertRecord(
    baseId: string,
    tableSlug: string,
    matchFields: string[],
    data: Record<string, unknown>,
  ): { action: 'created' | 'updated'; row: Record<string, unknown> } {
    if (matchFields.length === 0) {
      throw new Error('upsertRecord requiere al menos un campo en matchFields.');
    }
    const fields = this.listTableFields(baseId, tableSlug);
    const fieldMap = new Map(fields.map((f) => [f.name, f]));
    const linkChecker = this.makeLinkExistsChecker(baseId);

    const filters: FilterCondition[] = matchFields.map((col) => {
      if (!Object.prototype.hasOwnProperty.call(data, col)) {
        throw new Error(`El campo matchField "${col}" falta en data.`);
      }
      const fieldDef = fieldMap.get(col);
      if (fieldDef && !isVirtualField(fieldDef.type)) {
        const serialized = validateAndSerializeFieldValue(fieldDef, data[col], linkChecker);
        if (fieldDef.type === 'multi_select') {
          const parsed =
            typeof serialized === 'string' ? JSON.parse(serialized) : [];
          return { column: col, operator: 'eq', value: parsed };
        }
        return { column: col, operator: 'eq', value: serialized };
      }
      return { column: col, operator: 'eq', value: data[col] };
    });

    return this.store.withTransaction(() => {
      const existing = this.readRecords(baseId, tableSlug, { filters, limit: 2 });
      if (existing.rows.length > 0) {
        const id = existing.rows[0].id as string | number;
        const updated = this.updateRecord(baseId, tableSlug, id, data);
        return { action: 'updated', row: updated.row };
      }
      const created = this.createRecord(baseId, tableSlug, data);
      return { action: 'created', row: created.row };
    });
  }

  batchCreateRecords(
    baseId: string,
    tableSlug: string,
    records: Record<string, unknown>[],
  ): Record<string, unknown>[] {
    return this.store.withTransaction(() =>
      records.map((rec) => this.createRecord(baseId, tableSlug, rec).row),
    );
  }

  batchUpdateRecords(
    baseId: string,
    tableSlug: string,
    updates: Array<{ id: string | number; data: Record<string, unknown> }>,
  ): Record<string, unknown>[] {
    return this.store.withTransaction(() =>
      updates.map((item) => this.updateRecord(baseId, tableSlug, item.id, item.data).row),
    );
  }

  searchRecords(
    baseId: string,
    query: string,
    options: { tableSlug?: string; limit?: number; filterTable?: (tableSlug: string) => boolean } = {},
  ): Array<{ table: string; row: Record<string, unknown> }> {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return [];
    }
    const maxResults = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const tables = (options.tableSlug
      ? [this.getTable(baseId, options.tableSlug)]
      : this.listTables(baseId)
    ).filter((t) => !options.filterTable || options.filterTable(t.slug));

    const matches: Array<{ table: string; row: Record<string, unknown> }> = [];
    const PAGE_SIZE = 500;
    const MAX_SCAN_ROWS_PER_TABLE = 10_000;

    for (const table of tables) {
      let offset = 0;
      while (offset < MAX_SCAN_ROWS_PER_TABLE) {
        const { rows, total } = this.readRecords(baseId, table.slug, {
          limit: PAGE_SIZE,
          offset,
        });
        for (const row of rows) {
          const hit = Object.values(row).some((val) => {
            if (val === null || val === undefined) return false;
            const str =
              typeof val === 'object' ? JSON.stringify(val) : String(val);
            return str.toLowerCase().includes(needle);
          });
          if (hit) {
            matches.push({ table: table.slug, row });
            if (matches.length >= maxResults) {
              return matches;
            }
          }
        }
        offset += rows.length;
        if (rows.length < PAGE_SIZE || offset >= total) {
          break;
        }
      }
    }
    return matches;
  }

  exportTable(
    baseId: string,
    tableSlug: string,
    format: 'json' | 'csv',
    options?: { viewId?: string; expandLinks?: boolean },
  ): { format: 'json' | 'csv'; content: string; rowCount: number; truncated: boolean } {
    const PAGE_SIZE = 500;
    const MAX_EXPORT_ROWS = 10_000;
    const allRows: Record<string, unknown>[] = [];
    let offset = 0;
    let total = 0;

    while (offset < MAX_EXPORT_ROWS) {
      const pageLimit = Math.min(PAGE_SIZE, MAX_EXPORT_ROWS - allRows.length);
      const page = options?.viewId
        ? this.queryView(options.viewId, {
            limit: pageLimit,
            offset,
            expandLinks: options.expandLinks,
          })
        : this.readRecords(baseId, tableSlug, {
            limit: pageLimit,
            offset,
            expandLinks: options?.expandLinks,
          });
      total = page.total;
      allRows.push(...page.rows);
      offset += page.rows.length;
      if (page.rows.length < pageLimit || offset >= total) {
        break;
      }
    }

    const truncated = total > allRows.length;

    if (format === 'csv') {
      const table = this.getTable(baseId, tableSlug);
      const cols = ['id', ...table.fields.map((f) => f.name), 'created_at', 'updated_at'];
      return {
        format: 'csv',
        content: serializeCsv(allRows, cols),
        rowCount: allRows.length,
        truncated,
      };
    }

    return {
      format: 'json',
      content: JSON.stringify(allRows, null, 2),
      rowCount: allRows.length,
      truncated,
    };
  }

  importRecords(
    baseId: string,
    tableSlug: string,
    format: 'json' | 'csv',
    content: string,
    options?: { upsertMatchFields?: string[]; ignoreUnknownFields?: boolean },
  ): { created: number; updated: number; rows: Record<string, unknown>[] } {
    const MAX_IMPORT_ROWS = 1_000;
    const table = this.getTable(baseId, tableSlug);
    const fieldMap = new Map(table.fields.map((f) => [f.name, f]));

    let rawItems: Record<string, unknown>[];
    if (format === 'csv') {
      rawItems = parseCsv(content).map((csvRow, rowIdx) => {
        const coerced: Record<string, unknown> = {};
        for (const [key, strVal] of Object.entries(csvRow)) {
          if (RESERVED_SYSTEM_COLUMNS.has(key)) continue;
          const field = fieldMap.get(key);
          if (!field) {
            if (options?.ignoreUnknownFields) continue;
            throw new Error(
              `Columna CSV desconocida "${key}" en fila ${rowIdx + 1} de "${tableSlug}".`,
            );
          }
          if (isVirtualField(field.type)) continue;
          if (strVal === '') {
            coerced[key] = null;
            continue;
          }
          if (field.type === 'number' || field.type === 'currency' || field.type === 'percent' || field.type === 'rating') {
            coerced[key] = Number(strVal);
          } else if (field.type === 'checkbox') {
            const norm = strVal.trim().toLowerCase();
            if (norm === 'true' || norm === '1') {
              coerced[key] = true;
            } else if (norm === 'false' || norm === '0') {
              coerced[key] = false;
            } else {
              throw new Error(
                `Valor booleano inválido "${strVal}" para checkbox "${field.name}" en fila ${rowIdx + 1}.`,
              );
            }
          } else if (field.type === 'multi_select' || field.type === 'json' || (field.type === 'link' && field.options.multiple)) {
            try {
              coerced[key] = JSON.parse(strVal);
            } catch {
              coerced[key] = strVal;
            }
          } else {
            coerced[key] = strVal;
          }
        }
        return coerced;
      });
    } else {
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) {
        throw new Error('El contenido JSON a importar debe ser un arreglo de objetos.');
      }
      rawItems = parsed as Record<string, unknown>[];
    }

    if (rawItems.length > MAX_IMPORT_ROWS) {
      throw new Error(
        `El lote de importación (${rawItems.length} filas) excede el máximo de ${MAX_IMPORT_ROWS} filas por operación.`,
      );
    }

    return this.store.withTransaction(() => {
      let created = 0;
      let updated = 0;
      const outRows: Record<string, unknown>[] = [];

      for (const item of rawItems) {
        if (options?.upsertMatchFields && options.upsertMatchFields.length > 0) {
          const res = this.upsertRecord(baseId, tableSlug, options.upsertMatchFields, item);
          if (res.action === 'created') created++;
          else updated++;
          outRows.push(res.row);
        } else {
          const res = this.createRecord(baseId, tableSlug, item);
          created++;
          outRows.push(res.row);
        }
      }

      return { created, updated, rows: outRows };
    });
  }

  // =========================================================================
  // Comments
  // =========================================================================

  addComment(
    baseId: string,
    tableSlug: string,
    rowId: string | number,
    author: string,
    body: string,
  ): AirtableComment {
    const existing = this.getRecord(baseId, tableSlug, rowId);
    if (!existing) {
      throw new Error(`No existe el registro "${rowId}" en "${tableSlug}".`);
    }
    const id = `cmt_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.driver.run(
      `INSERT INTO "_mcp_comments" (
        "id", "base_id", "table_slug", "row_id", "author", "body", "created_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      baseId,
      tableSlug,
      String(rowId),
      author,
      body,
      createdAt,
    );

    this.hub.notifyResourceUpdated(
      `sqlite://bases/${baseId}/tables/${tableSlug}/rows/${encodeURIComponent(String(rowId))}/comments`,
    );

    return {
      id,
      baseId,
      tableSlug,
      rowId: String(rowId),
      author,
      body,
      createdAt,
    };
  }

  listComments(
    baseId: string,
    tableSlug: string,
    rowId: string | number,
  ): AirtableComment[] {
    const rows = this.driver.all<RawCommentRow>(
      `SELECT * FROM "_mcp_comments"
       WHERE "base_id" = ? AND "table_slug" = ? AND "row_id" = ?
       ORDER BY "created_at" ASC`,
      baseId,
      tableSlug,
      String(rowId),
    );
    return rows.map((r) => this.parseCommentRow(r));
  }

  getComment(id: string): AirtableComment | null {
    const existing = this.driver.get<RawCommentRow>(
      `SELECT * FROM "_mcp_comments" WHERE "id" = ?`,
      id,
    );
    return existing ? this.parseCommentRow(existing) : null;
  }

  deleteComment(id: string): boolean {
    const existing = this.driver.get<RawCommentRow>(
      `SELECT * FROM "_mcp_comments" WHERE "id" = ?`,
      id,
    );
    if (!existing) return false;
    this.driver.run(`DELETE FROM "_mcp_comments" WHERE "id" = ?`, id);
    this.hub.notifyResourceUpdated(
      `sqlite://bases/${existing.base_id}/tables/${existing.table_slug}/rows/${encodeURIComponent(existing.row_id)}/comments`,
    );
    return true;
  }

  // =========================================================================
  // Saved Views (Observable via subscriptions/listen)
  // =========================================================================

  private validateViewSpec(
    baseId: string,
    tableSlug: string,
    spec: {
      filters?: FilterCondition[];
      sorts?: OrderBy[];
      visibleFields?: string[] | null;
      groupBy?: string | null;
    },
  ): void {
    const fields = this.listTableFields(baseId, tableSlug);
    const validCols = new Set<string>([
      'id',
      'created_at',
      'updated_at',
      ...fields.map((f) => f.name),
    ]);

    for (const f of spec.filters ?? []) {
      if (!validCols.has(f.column)) {
        throw new Error(
          `El campo de filtro "${f.column}" no existe en la tabla "${tableSlug}".`,
        );
      }
    }
    for (const s of spec.sorts ?? []) {
      if (!validCols.has(s.column)) {
        throw new Error(
          `El campo de ordenamiento "${s.column}" no existe en la tabla "${tableSlug}".`,
        );
      }
    }
    for (const vf of spec.visibleFields ?? []) {
      if (!validCols.has(vf)) {
        throw new Error(
          `El campo visible "${vf}" no existe en la tabla "${tableSlug}".`,
        );
      }
    }
    if (spec.groupBy && !validCols.has(spec.groupBy)) {
      throw new Error(
        `El campo groupBy "${spec.groupBy}" no existe en la tabla "${tableSlug}".`,
      );
    }
  }

  createView(input: {
    baseId?: string;
    tableSlug: string;
    name: string;
    type?: 'grid' | 'kanban' | 'list';
    filters?: FilterCondition[];
    sorts?: OrderBy[];
    visibleFields?: string[];
    groupBy?: string;
  }): AirtableView {
    const baseId = input.baseId ?? 'default';
    this.getRawTable(baseId, input.tableSlug);
    this.validateViewSpec(baseId, input.tableSlug, input);
    const id = `view_${randomUUID()}`;
    const now = new Date().toISOString();

    this.driver.run(
      `INSERT INTO "_mcp_views" (
        "id", "base_id", "table_slug", "name", "type",
        "filters_json", "sorts_json", "visible_fields_json", "group_by",
        "created_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      baseId,
      input.tableSlug,
      input.name,
      input.type ?? (input.groupBy ? 'kanban' : 'grid'),
      JSON.stringify(input.filters ?? []),
      JSON.stringify(input.sorts ?? []),
      input.visibleFields ? JSON.stringify(input.visibleFields) : null,
      input.groupBy ?? null,
      now,
      now,
    );

    this.hub.notifyResourcesListChanged();
    return this.getView(id)!;
  }

  getView(id: string): AirtableView | null {
    const row = this.driver.get<RawViewRow>(
      `SELECT * FROM "_mcp_views" WHERE "id" = ?`,
      id,
    );
    return row ? this.parseViewRow(row) : null;
  }

  listViews(baseId?: string, tableSlug?: string): AirtableView[] {
    let rows: RawViewRow[];
    if (baseId && tableSlug) {
      rows = this.driver.all<RawViewRow>(
        `SELECT * FROM "_mcp_views" WHERE "base_id" = ? AND "table_slug" = ? ORDER BY "created_at" ASC`,
        baseId,
        tableSlug,
      );
    } else if (baseId) {
      rows = this.driver.all<RawViewRow>(
        `SELECT * FROM "_mcp_views" WHERE "base_id" = ? ORDER BY "created_at" ASC`,
        baseId,
      );
    } else {
      rows = this.driver.all<RawViewRow>(
        `SELECT * FROM "_mcp_views" ORDER BY "created_at" ASC`,
      );
    }
    return rows.map((r) => this.parseViewRow(r));
  }

  updateView(
    id: string,
    updates: {
      name?: string;
      type?: 'grid' | 'kanban' | 'list';
      filters?: FilterCondition[];
      sorts?: OrderBy[];
      visibleFields?: string[] | null;
      groupBy?: string | null;
    },
  ): AirtableView {
    const existing = this.getView(id);
    if (!existing) {
      throw new Error(`La vista "${id}" no existe.`);
    }
    this.validateViewSpec(existing.baseId, existing.tableSlug, {
      filters: updates.filters ?? existing.filters,
      sorts: updates.sorts ?? existing.sorts,
      visibleFields:
        updates.visibleFields === null
          ? null
          : (updates.visibleFields ?? existing.visibleFields),
      groupBy:
        updates.groupBy === null ? null : (updates.groupBy ?? existing.groupBy),
    });
    const now = new Date().toISOString();
    this.driver.run(
      `UPDATE "_mcp_views"
       SET "name" = ?, "type" = ?, "filters_json" = ?, "sorts_json" = ?,
           "visible_fields_json" = ?, "group_by" = ?, "updated_at" = ?
       WHERE "id" = ?`,
      updates.name ?? existing.name,
      updates.type ?? existing.type,
      JSON.stringify(updates.filters ?? existing.filters),
      JSON.stringify(updates.sorts ?? existing.sorts),
      updates.visibleFields === null
        ? null
        : JSON.stringify(updates.visibleFields ?? existing.visibleFields ?? null),
      updates.groupBy === null ? null : (updates.groupBy ?? existing.groupBy ?? null),
      now,
      id,
    );
    this.hub.notifyResourceUpdated(existing.resourceUri);
    return this.getView(id)!;
  }

  deleteView(id: string): boolean {
    const now = new Date().toISOString();
    const deleted = this.store.withTransaction(() => {
      const info = this.driver.run(`DELETE FROM "_mcp_views" WHERE "id" = ?`, id);
      const wasDeleted = Number(info.changes) > 0;
      if (wasDeleted) {
        this.cleanupUiPagesForViewDelete(id, now);
      }
      return wasDeleted;
    });
    if (deleted) {
      this.hub.notifyResourcesListChanged();
    }
    return deleted;
  }

  queryView(
    viewId: string,
    options: { limit?: number; offset?: number; expandLinks?: boolean } = {},
  ): {
    view: AirtableView;
    rows: Record<string, unknown>[];
    total: number;
    groups?: Record<string, Record<string, unknown>[]>;
  } {
    const view = this.getView(viewId);
    if (!view) {
      throw new Error(`La vista "${viewId}" no existe.`);
    }
    const result = this.readRecords(view.baseId, view.tableSlug, {
      filters: view.filters,
      sorts: view.sorts,
      visibleFields: view.visibleFields,
      limit: options.limit,
      offset: options.offset,
      expandLinks: options.expandLinks,
    });

    if (view.groupBy) {
      const groups: Record<string, Record<string, unknown>[]> = {};
      for (const row of result.rows) {
        const rawKey: unknown = row[view.groupBy];
        const key =
          rawKey === null || rawKey === undefined || rawKey === ''
            ? '(unassigned)'
            : String(rawKey);
        if (!groups[key]) groups[key] = [];
        groups[key].push(row);
      }
      return { view, rows: result.rows, total: result.total, groups };
    }

    return { view, rows: result.rows, total: result.total };
  }

  // =========================================================================
  // Reactive Event Hook (Views + Automations)
  // =========================================================================

  private handleStoreEvent(event: DbEventRecord): void {
    const tableRow = this.driver.get<RawTableRow>(
      `SELECT * FROM "_mcp_tables" WHERE "physical_table" = ?`,
      event.table,
    );

    if (!tableRow) {
      return;
    }

    const baseId = tableRow.base_id;
    const tableSlug = tableRow.slug;
    const hydratedBefore = event.before
      ? this.hydrateTableRows(baseId, tableSlug, [event.before])[0]
      : null;
    const hydratedAfter = event.after
      ? this.hydrateTableRows(baseId, tableSlug, [event.after])[0]
      : null;

    // 1. Notify affected saved views
    const views = this.listViews(baseId, tableSlug);
    for (const view of views) {
      const matches =
        view.filters.length === 0 ||
        matchesAllFilters(hydratedAfter, view.filters) ||
        matchesAllFilters(hydratedBefore, view.filters);
      if (matches) {
        this.hub.notifyResourceUpdated(view.resourceUri);
      }
    }

    // 2. Run matching reactive automations (unless suppressed for bulk snapshot import)
    if (this.automationSuppressionDepth === 0) {
      this.automations.handleDbEvent(
        baseId,
        tableSlug,
        event,
        hydratedBefore,
        hydratedAfter,
      );
    }
  }
}
