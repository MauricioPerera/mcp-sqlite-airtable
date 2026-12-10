import * as z from 'zod/v4';
import { FilterConditionSchema, OrderBySchema } from '../types.js';
import { validateIdentifier } from '../db/sqlSafety.js';
import { validateWebhookUrl } from '../events/webhookDispatcher.js';
import { assertPermission, hasUnrestrictedTableScope, type AuthPrincipal } from '../auth/authTypes.js';
import type { UiStore } from '../ui/uiStore.js';
import {
  UiAccessModeSchema,
  UiFormFieldConfigObjectSchema,
  UiPageTypeSchema,
  UiThemeSchema,
} from '../ui/uiTypes.js';
import { normalizeLinkIds, isVirtualField, hydratedFieldInput, orderFormulaFields } from './fieldEngine.js';
import { validateFormula } from './formulaEngine.js';
import type { AirtableEngine } from './airtableEngine.js';
import {
  AirtableFieldInputSchema,
  AutomationActionSchema,
  AutomationTriggerSchema,
  type AirtableFieldInput,
  type AirtableFieldDefinition,
  type AutomationAction,
} from './types.js';
import { UserRoleSchema } from '../auth/authTypes.js';

export const BASE_SNAPSHOT_VERSION = '1.0' as const;
export const MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE = 10_000;
// No global row cap: the exporter can include 10000 rows in each of many tables.

export const BaseSnapshotImportModeSchema = z.enum(['create_new', 'merge', 'replace']);
export type BaseSnapshotImportMode = z.infer<typeof BaseSnapshotImportModeSchema>;

export const BaseSnapshotBaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
});

export const BaseSnapshotTableSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  primaryField: z.string().min(1),
  fields: z.array(AirtableFieldInputSchema).min(1),
});

export const BaseSnapshotViewSchema = z.object({
  id: z.string().min(1).optional(),
  tableSlug: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['grid', 'kanban', 'list']).default('grid'),
  filters: z.array(FilterConditionSchema).default([]),
  sorts: z.array(OrderBySchema).default([]),
  visibleFields: z.array(z.string().min(1)).optional(),
  groupBy: z.string().min(1).optional(),
});

export const BaseSnapshotAutomationSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  trigger: AutomationTriggerSchema,
  actions: z.array(AutomationActionSchema).min(1),
  maxDepth: z.number().int().min(1).max(20).default(5),
});

export const BaseSnapshotUiPageSchema = z.object({
  slug: z.string().min(1),
  type: UiPageTypeSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  tableSlug: z.string().min(1),
  viewId: z.string().optional(),
  accessMode: UiAccessModeSchema,
  allowedUsers: z.array(z.string().min(1)).optional().default([]),
  allowedRoles: z.array(UserRoleSchema).optional().default([]),
  enabled: z.boolean().optional().default(true),
  fields: z.array(UiFormFieldConfigObjectSchema).optional(),
  hiddenDefaults: z.record(z.string(), z.unknown()).optional(),
  visibleFields: z.array(z.string().min(1)).optional(),
  groupBy: z.string().min(1).optional(),
  forcedFilters: z.array(FilterConditionSchema).optional().default([]),
  sorts: z.array(OrderBySchema).optional().default([]),
  allowCreate: z.boolean().optional().default(false),
  allowUpdate: z.boolean().optional().default(false),
  allowDelete: z.boolean().optional().default(false),
  liveSse: z.boolean().optional().default(true),
  honeypot: z.boolean().optional().default(true),
  submitLabel: z.string().optional().default('Enviar'),
  successMessage: z.string().optional().default('Registro guardado correctamente.'),
  redirectUrl: z.string().optional(),
  pageSize: z.number().int().min(1).max(100).optional().default(25),
  theme: UiThemeSchema.optional(),
});

export const BaseSnapshotCommentSchema = z.object({
  tableSlug: z.string().min(1),
  rowId: z.union([z.string(), z.number()]),
  author: z.string().min(1),
  body: z.string().min(1),
});

export const BaseSnapshotSchema = z.object({
  formatVersion: z.literal(BASE_SNAPSHOT_VERSION),
  exportedAt: z.string().min(1),
  base: BaseSnapshotBaseSchema,
  tables: z.array(BaseSnapshotTableSchema),
  views: z.array(BaseSnapshotViewSchema).default([]),
  automations: z.array(BaseSnapshotAutomationSchema).default([]),
  uiPages: z.array(BaseSnapshotUiPageSchema).optional(),
  data: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).optional(),
  comments: z.array(BaseSnapshotCommentSchema).optional(),
  metadata: z
    .object({
      redactedAutomationSecrets: z.number().int().nonnegative().optional(),
      truncatedTables: z.array(z.string()).optional(),
    })
    .optional(),
});

export type BaseSnapshot = z.infer<typeof BaseSnapshotSchema>;
export type BaseSnapshotTable = z.infer<typeof BaseSnapshotTableSchema>;

export interface ExportBaseOptions {
  baseId: string;
  tables?: string[];
  includeData?: boolean;
  includeViews?: boolean;
  includeAutomations?: boolean;
  includeComments?: boolean;
  includeUiPages?: boolean;
  maxRowsPerTable?: number;
}

export interface ExportBaseSummary {
  baseId: string;
  tableCount: number;
  viewCount: number;
  automationCount: number;
  uiPageCount: number;
  rowCounts: Record<string, number>;
  totalRows: number;
  commentCount: number;
  truncatedTables: string[];
  redactedAutomationSecrets: number;
}

export interface ImportBaseOptions {
  snapshot: BaseSnapshot;
  targetBaseId?: string;
  targetBaseName?: string;
  mode?: BaseSnapshotImportMode;
  includeData?: boolean;
  includeViews?: boolean;
  includeAutomations?: boolean;
  includeComments?: boolean;
  includeUiPages?: boolean;
  uiSlugPrefix?: string;
  dryRun?: boolean;
}

export interface ImportBaseResult {
  dryRun: boolean;
  baseId: string;
  mode: BaseSnapshotImportMode;
  createdBase: boolean;
  tablesCreated: number;
  tablesMerged: number;
  fieldsAdded: number;
  viewsCreated: number;
  automationsCreated: number;
  uiPagesCreated: number;
  rowsImported: Record<string, number>;
  totalRowsImported: number;
  commentsImported: number;
  warnings: string[];
}

/**
 * Parses and schema-validates a raw JSON string or snapshot object.
 */
export function parseBaseSnapshot(input: string | Record<string, unknown>): BaseSnapshot {
  const parsed: unknown = typeof input === 'string' ? JSON.parse(input) : input;
  return BaseSnapshotSchema.parse(parsed);
}

/**
 * Orders tables so dependencies referenced by `link` fields come first
 * whenever acyclic, breaking cycles deterministically by input order.
 */
export function sortTablesTopologically<
  T extends {
    slug: string;
    fields: Array<{ type: string; options?: { targetTable?: string } }>;
  },
>(tables: T[]): T[] {
  const bySlug = new Map<string, T>();
  const deps = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();

  for (const t of tables) {
    bySlug.set(t.slug, t);
    deps.set(t.slug, new Set());
    dependents.set(t.slug, []);
  }

  for (const t of tables) {
    const tDeps = deps.get(t.slug)!;
    for (const f of t.fields) {
      if (f.type === 'link' && f.options?.targetTable) {
        const target = f.options.targetTable;
        if (target !== t.slug && bySlug.has(target) && !tDeps.has(target)) {
          tDeps.add(target);
          dependents.get(target)!.push(t.slug);
        }
      }
    }
  }

  const inDegree = new Map<string, number>();
  const queue: string[] = [];
  for (const t of tables) {
    const deg = deps.get(t.slug)!.size;
    inDegree.set(t.slug, deg);
    if (deg === 0) {
      queue.push(t.slug);
    }
  }

  const ordered: T[] = [];
  const emitted = new Set<string>();

  while (ordered.length < tables.length) {
    if (queue.length === 0) {
      // Break dependency cycle deterministically using first remaining table
      const nextFallback = tables.find((t) => !emitted.has(t.slug));
      if (!nextFallback) break;
      queue.push(nextFallback.slug);
    }
    const slug = queue.shift()!;
    if (emitted.has(slug)) continue;
    emitted.add(slug);
    ordered.push(bySlug.get(slug)!);

    for (const depSlug of dependents.get(slug) ?? []) {
      const nextDeg = (inDegree.get(depSlug) ?? 0) - 1;
      inDegree.set(depSlug, nextDeg);
      if (nextDeg <= 0 && !emitted.has(depSlug)) {
        queue.push(depSlug);
      }
    }
  }

  return ordered;
}

function sanitizeAutomationActionsForExport(
  actions: AutomationAction[],
): { actions: AutomationAction[]; redactedCount: number } {
  let redactedCount = 0;
  const cleaned = actions.map((act) => {
    if (act.type !== 'webhook') return act;
    const copy = { ...act };
    if (copy.secret !== undefined) {
      delete copy.secret;
      redactedCount++;
    }
    return copy;
  });
  return { actions: cleaned, redactedCount };
}

/**
 * Exports a base's schema, views, automations (with secrets redacted), UI pages,
 * comments, and records as a portable JSON snapshot.
 */
export function exportBaseSnapshot(
  deps: { airtable: AirtableEngine; uiStore?: UiStore },
  options: ExportBaseOptions,
): { snapshot: BaseSnapshot; summary: ExportBaseSummary } {
  const { airtable, uiStore } = deps;
  const schema = airtable.getBaseSchema(options.baseId);
  const selectedSet = options.tables ? new Set(options.tables) : null;

  if (selectedSet) {
    const knownSlugs = new Set(schema.tables.map((t) => t.slug));
    for (const requested of selectedSet) {
      if (!knownSlugs.has(requested)) {
        throw new Error(
          `La tabla "${requested}" solicitada en export no existe en la base "${options.baseId}".`,
        );
      }
    }
  }

  const rawSelectedTables = selectedSet
    ? schema.tables.filter((t) => selectedSet.has(t.slug))
    : schema.tables;
  const orderedTables = sortTablesTopologically(rawSelectedTables);
  const includedSlugSet = new Set(orderedTables.map((t) => t.slug));

  const exportedTables: BaseSnapshotTable[] = orderedTables.map((t) => ({
    slug: t.slug,
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    primaryField: t.primaryField,
    fields: [...t.fields]
      .sort((a, b) => a.position - b.position)
      .map((f) => ({
        name: f.name,
        type: f.type,
        required: f.required,
        unique: f.unique,
        ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
        ...(f.description ? { description: f.description } : {}),
        options: f.options,
      })),
  }));

  const includeViews = options.includeViews ?? true;
  const exportedViews = includeViews
    ? schema.views
        .filter((v) => includedSlugSet.has(v.tableSlug))
        .map((v) => ({
          id: v.id,
          tableSlug: v.tableSlug,
          name: v.name,
          type: v.type,
          filters: v.filters,
          sorts: v.sorts,
          ...(v.visibleFields ? { visibleFields: v.visibleFields } : {}),
          ...(v.groupBy ? { groupBy: v.groupBy } : {}),
        }))
    : [];

  const includeAutomations = options.includeAutomations ?? true;
  let redactedAutomationSecrets = 0;
  const exportedAutomations = includeAutomations
    ? schema.automations
        .filter((a) => a.trigger.table === '*' || includedSlugSet.has(a.trigger.table))
        .map((a) => {
          const { actions, redactedCount } = sanitizeAutomationActionsForExport(a.actions);
          redactedAutomationSecrets += redactedCount;
          return {
            name: a.name,
            enabled: a.enabled,
            trigger: a.trigger,
            actions,
            maxDepth: a.maxDepth,
          };
        })
    : [];

  const includeUiPages = options.includeUiPages ?? false;
  const exportedUiPages =
    includeUiPages && uiStore
      ? uiStore
          .listPages({ baseId: options.baseId })
          .filter((p) => includedSlugSet.has(p.tableSlug))
          .map((p) => ({
            slug: p.slug,
            type: p.type,
            title: p.title,
            ...(p.description ? { description: p.description } : {}),
            tableSlug: p.tableSlug,
            ...(p.viewId ? { viewId: p.viewId } : {}),
            accessMode: p.accessMode,
            allowedUsers: p.allowedUsers,
            allowedRoles: p.allowedRoles,
            enabled: p.enabled,
            ...(p.fields ? { fields: p.fields } : {}),
            ...(p.hiddenDefaults ? { hiddenDefaults: p.hiddenDefaults } : {}),
            ...(p.visibleFields ? { visibleFields: p.visibleFields } : {}),
            ...(p.groupBy ? { groupBy: p.groupBy } : {}),
            forcedFilters: p.forcedFilters,
            sorts: p.sorts,
            allowCreate: p.allowCreate,
            allowUpdate: p.allowUpdate,
            allowDelete: p.allowDelete,
            liveSse: p.liveSse,
            honeypot: p.honeypot,
            submitLabel: p.submitLabel,
            successMessage: p.successMessage,
            ...(p.redirectUrl ? { redirectUrl: p.redirectUrl } : {}),
            pageSize: p.pageSize,
            theme: p.theme,
          }))
      : undefined;

  const includeData = options.includeData ?? true;
  const includeComments = options.includeComments ?? false;
  const rowCap = Math.min(
    Math.max(1, options.maxRowsPerTable ?? MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE),
    MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE,
  );
  const data: Record<string, Array<Record<string, unknown>>> | undefined = includeData
    ? {}
    : undefined;
  const exportedComments: Array<z.infer<typeof BaseSnapshotCommentSchema>> | undefined =
    includeData && includeComments ? [] : undefined;
  const rowCounts: Record<string, number> = {};
  const truncatedTables: string[] = [];
  let totalRows = 0;

  if (includeData && data) {
    for (const table of orderedTables) {
      const physicalFields = table.fields
        .filter((f) => !isVirtualField(f.type))
        .map((f) => f.name);
      const rows: Array<Record<string, unknown>> = [];
      let offset = 0;
      let total = 0;

      while (offset < rowCap) {
        const pageLimit = Math.min(500, rowCap - rows.length);
        const page = airtable.readRecords(options.baseId, table.slug, {
          limit: pageLimit,
          offset,
          expandLinks: false,
        });
        total = page.total;
        for (const r of page.rows) {
          const cleanRow: Record<string, unknown> = { id: r.id };
          for (const fname of physicalFields) {
            if (Object.prototype.hasOwnProperty.call(r, fname)) {
              cleanRow[fname] = r[fname];
            }
          }
          rows.push(cleanRow);
          if (exportedComments && r.id !== undefined && r.id !== null) {
            const rowComments = airtable.listComments(
              options.baseId,
              table.slug,
              r.id as string | number,
            );
            for (const c of rowComments) {
              exportedComments.push({
                tableSlug: table.slug,
                rowId: c.rowId,
                author: c.author,
                body: c.body,
              });
            }
          }
        }
        offset += page.rows.length;
        if (page.rows.length < pageLimit || offset >= total) {
          break;
        }
      }

      if (total > rows.length) {
        truncatedTables.push(table.slug);
      }
      data[table.slug] = rows;
      rowCounts[table.slug] = rows.length;
      totalRows += rows.length;
    }
  }

  const snapshot: BaseSnapshot = {
    formatVersion: BASE_SNAPSHOT_VERSION,
    exportedAt: new Date().toISOString(),
    base: {
      id: schema.base.id,
      name: schema.base.name,
      ...(schema.base.description ? { description: schema.base.description } : {}),
    },
    tables: exportedTables,
    views: exportedViews,
    automations: exportedAutomations,
    ...(exportedUiPages !== undefined ? { uiPages: exportedUiPages } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(exportedComments !== undefined ? { comments: exportedComments } : {}),
    ...((redactedAutomationSecrets > 0 || truncatedTables.length > 0)
      ? {
          metadata: {
            ...(redactedAutomationSecrets > 0 ? { redactedAutomationSecrets } : {}),
            ...(truncatedTables.length > 0 ? { truncatedTables } : {}),
          },
        }
      : {}),
  };

  return {
    snapshot,
    summary: {
      baseId: options.baseId,
      tableCount: exportedTables.length,
      viewCount: exportedViews.length,
      automationCount: exportedAutomations.length,
      uiPageCount: exportedUiPages?.length ?? 0,
      rowCounts,
      totalRows,
      commentCount: exportedComments?.length ?? 0,
      truncatedTables,
      redactedAutomationSecrets,
    },
  };
}

function buildLinksByTable(tables: BaseSnapshotTable[]): Map<string, Map<string, { targetTable: string; multiple: boolean; required: boolean }>> {
  const map = new Map<string, Map<string, { targetTable: string; multiple: boolean; required: boolean }>>();
  for (const t of tables) {
    const fieldLinks = new Map<string, { targetTable: string; multiple: boolean; required: boolean }>();
    for (const f of t.fields) {
      if (f.type === 'link' && f.options?.targetTable) {
        fieldLinks.set(f.name, {
          targetTable: f.options.targetTable,
          multiple: Boolean(f.options.multiple),
          required: Boolean(f.required),
        });
      }
    }
    map.set(t.slug, fieldLinks);
  }
  return map;
}

/**
 * Verifies every RBAC permission required to import a snapshot before any DB write.
 */
export function assertImportBasePermissions(
  principal: AuthPrincipal,
  deps: { airtable: AirtableEngine },
  snapshot: BaseSnapshot,
  options: Omit<ImportBaseOptions, 'snapshot'>,
): void {
  const targetBaseId = validateIdentifier(options.targetBaseId ?? snapshot.base.id);
  const mode: BaseSnapshotImportMode = options.mode ?? 'create_new';
  const includeData = options.includeData ?? true;
  const includeComments = options.includeComments ?? true;
  const includeAutomations = options.includeAutomations ?? true;
  const includeUiPages = options.includeUiPages ?? false;

  assertPermission(principal, 'schema', { baseId: targetBaseId });
  for (const t of snapshot.tables) {
    assertPermission(principal, 'schema', { baseId: targetBaseId, table: t.slug });
  }

  if (mode === 'replace') {
    assertPermission(principal, 'delete', { baseId: targetBaseId });
    const existingBase = deps.airtable.getBase(targetBaseId);
    if (existingBase) {
      for (const existingTable of deps.airtable.listTables(targetBaseId)) {
        assertPermission(principal, 'schema', { baseId: targetBaseId, table: existingTable.slug });
        assertPermission(principal, 'delete', { baseId: targetBaseId, table: existingTable.slug });
      }
    }
  }

  if (includeData && snapshot.data) {
    const ordered = sortTablesTopologically(snapshot.tables);
    const linksByTable = buildLinksByTable(ordered);
    const orderIdx = new Map(ordered.map((t, idx) => [t.slug, idx]));

    for (const [tableSlug, rows] of Object.entries(snapshot.data)) {
      if (rows.length === 0) continue;
      assertPermission(principal, 'create', { baseId: targetBaseId, table: tableSlug });
      const links = linksByTable.get(tableSlug);
      const myIdx = orderIdx.get(tableSlug) ?? 0;
      if (links) {
        const hasDeferredLink = [...links.values()].some((lnk) => {
          const targetIdx = orderIdx.get(lnk.targetTable);
          return targetIdx === undefined || targetIdx >= myIdx;
        });
        if (hasDeferredLink) {
          assertPermission(principal, 'update', { baseId: targetBaseId, table: tableSlug });
        }
      }
    }
  }

  if (includeData && includeComments && snapshot.comments) {
    const seenCommentTables = new Set<string>();
    for (const c of snapshot.comments) {
      if (!seenCommentTables.has(c.tableSlug)) {
        seenCommentTables.add(c.tableSlug);
        assertPermission(principal, 'create', { baseId: targetBaseId, table: c.tableSlug });
      }
    }
  }

  if (includeUiPages && snapshot.uiPages) {
    for (const p of snapshot.uiPages) {
      assertPermission(principal, 'schema', { baseId: targetBaseId, table: p.tableSlug });
    }
  }

  if (includeAutomations && snapshot.automations.length > 0) {
    assertPermission(principal, 'automations', { baseId: targetBaseId });
    for (const auto of snapshot.automations) {
      if (auto.trigger.table === '*') {
        if (!hasUnrestrictedTableScope(principal, ['read', 'automations'], targetBaseId)) {
          throw new Error(
            'Permiso denegado: trigger.table="*" en snapshot requiere acceso sin restricciones en todas las tablas.',
          );
        }
      } else {
        assertPermission(principal, 'read', {
          baseId: targetBaseId,
          table: auto.trigger.table,
        });
      }

      for (const act of auto.actions) {
        if (act.type === 'webhook') continue;
        const resolvedBase =
          act.baseId === undefined || act.baseId === snapshot.base.id
            ? targetBaseId
            : validateIdentifier(act.baseId);
        const resolvedTable = act.table ?? auto.trigger.table;
        if (resolvedBase !== targetBaseId) {
          assertPermission(principal, 'automations', { baseId: resolvedBase });
        }
        const needed =
          act.type === 'create_record' || act.type === 'add_comment'
            ? 'create'
            : act.type === 'update_record'
              ? 'update'
              : 'delete';
        if (resolvedTable === '*') {
          if (!hasUnrestrictedTableScope(principal, [needed], resolvedBase)) {
            throw new Error(
              `Permiso denegado: acción "${act.type}" con table="*" requiere alcance sin restricciones sobre "${resolvedBase}".`,
            );
          }
        } else {
          assertPermission(principal, needed, { baseId: resolvedBase, table: resolvedTable });
        }
      }
    }
  }
}

const snapshotId=(value:unknown):string=>{const text=String(value),n=Number(text);return text.trim()!==''&&Number.isSafeInteger(n)?String(n):text;};
function remapLinkValue(
  rawValue: unknown,
  multiple: boolean,
  targetMap: Map<string, string> | undefined,
  allowExistingTargetFallback: boolean,
  contextLabel: string,
): unknown {
  if (rawValue === null || rawValue === undefined) {
    return multiple ? [] : null;
  }

  const rawIds=normalizeLinkIds(rawValue,multiple);

  if (rawIds.length === 0) {
    return multiple ? [] : null;
  }

  const resolvedIds = rawIds.map((oldTargetId) => {
    const mapped = targetMap?.get(snapshotId(oldTargetId));
    if (mapped !== undefined) return mapped;
    if (allowExistingTargetFallback) return oldTargetId;
    throw new Error(
      `No se puede remapear referencia colgante "${oldTargetId}" en ${contextLabel}.`,
    );
  });

  return multiple ? resolvedIds : resolvedIds[0];
}

function clearDefaultBaseContents(airtable: AirtableEngine): void {
  for (const auto of airtable.automations.listAutomations('default')) {
    airtable.automations.deleteAutomation(auto.id);
  }
  for (const view of airtable.listViews('default')) {
    airtable.deleteView(view.id);
  }
  const existingTables = airtable.listTables('default');
  // Drop virtual fields and outbound links first so deleteTable never hits dependency blockers
  const pending=existingTables.flatMap(t=>t.fields.filter(f=>isVirtualField(f.type)).map(f=>({table:t.slug,field:f.name})));
  while(pending.length){
    let progressed=false,lastError:unknown;
    for(let i=pending.length-1;i>=0;i--){
      try {airtable.deleteField('default',pending[i].table,pending[i].field);pending.splice(i,1);progressed=true;}
      catch(error){lastError=error;}
    }
    if(!progressed)throw lastError??new Error('Dependencias virtuales cíclicas.');
  }
  for (const t of existingTables) {
    const refreshed = airtable.getTable('default', t.slug);
    for (const f of refreshed.fields) {
      if (f.type === 'link') {
        airtable.deleteField('default', t.slug, f.name);
      }
    }
  }
  for (const t of airtable.listTables('default')) {
    airtable.deleteTable('default', t.slug);
  }
}

function validateSnapshotForImport(
  deps: { airtable: AirtableEngine; uiStore?: UiStore; allowPrivateWebhooks?: boolean },
  snapshot: BaseSnapshot,
  options: Omit<ImportBaseOptions, 'snapshot'>,
): {
  targetBaseId: string;
  mode: BaseSnapshotImportMode;
  orderedTables: BaseSnapshotTable[];
  totalRows: number;
  warnings: string[];
} {
  const targetBaseId = validateIdentifier(options.targetBaseId ?? snapshot.base.id);
  const mode: BaseSnapshotImportMode = options.mode ?? 'create_new';
  const includeData = options.includeData ?? true;
  const includeAutomations = options.includeAutomations ?? true;
  const warnings: string[] = [];

  if (mode === 'create_new' && deps.airtable.getBase(targetBaseId)) {
    throw new Error(
      `La base "${targetBaseId}" ya existe y mode="create_new" no permite sobrescribirla. Usa mode="merge", mode="replace" o un targetBaseId distinto.`,
    );
  }

  if(mode==='replace'&&deps.airtable.getBase(targetBaseId))deps.airtable.assertBaseReplacementConsumers(targetBaseId);

  const seenTableSlugs = new Set<string>();
  for (const t of snapshot.tables) {
    const slug = validateIdentifier(t.slug);
    if (seenTableSlugs.has(slug)) {
      throw new Error(`Tabla duplicada "${slug}" en el snapshot.`);
    }
    seenTableSlugs.add(slug);
    validateIdentifier(t.primaryField);
    for (const f of t.fields) {
      validateIdentifier(f.name);
      if(f.type==='link'&&f.options?.targetBaseId&&f.options.targetBaseId!==snapshot.base.id)throw new Error('La importación de snapshots con enlaces entre bases requiere conservar y validar las referencias externas; no se modificó nada. Usa el respaldo SQLite completo para recuperar este conjunto.');
      if (f.type === 'formula' && f.options?.expression) {
        validateFormula(f.options.expression);
      }
      if (f.type === 'link' && f.options?.targetTable && !snapshot.tables.some((cand) => cand.slug === f.options!.targetTable)) {
        if (mode !== 'merge') {
          throw new Error(
            `El campo link "${t.slug}.${f.name}" referencia la tabla "${f.options.targetTable}" ausente del snapshot.`,
          );
        }
      }
    }
  }

  if (includeAutomations) {
    for (const auto of snapshot.automations) {
      for (const act of auto.actions) {
        if (act.type === 'webhook') {
          validateWebhookUrl(act.url, {
            allowPrivate: Boolean(deps.allowPrivateWebhooks),
          });
        }
      }
    }
  }

  let totalRows = 0;
  if (includeData && snapshot.data) {
    for (const [slug, rows] of Object.entries(snapshot.data)) {
      if (!seenTableSlugs.has(slug)) {
        throw new Error(`La sección data["${slug}"] referencia una tabla inexistente en snapshot.tables.`);
      }
      const ids=new Set<string>();
      for(const row of rows)if(row.id!==undefined&&row.id!==null){const key=snapshotId(row.id);if(ids.has(key))throw new Error(`ID duplicado en snapshot: ${slug}/${key}`);ids.add(key);}

      totalRows += rows.length;
    }
    // Imports are atomic; request size and available SQLite storage remain bounded separately.
  }

  if ((options.includeUiPages ?? false) && snapshot.uiPages && !deps.uiStore) {
    warnings.push('UiStore no está habilitado en este contexto; se omiten páginas UI.');
  }

  return {
    targetBaseId,
    mode,
    orderedTables: sortTablesTopologically(snapshot.tables),
    totalRows,
    warnings,
  };
}

/**
 * Restores or clones a BaseSnapshot into SQLite atomically within a single transaction.
 */
function snapshotVirtualDeclarations(tables:BaseSnapshotTable[],baseId:string){
  const byTable=new Map(tables.map(table=>[table.slug,table]));
  for(const table of tables){
    // Formula-only cycles are invalid; row-dependent recursion through links can be acyclic and valid.
    orderFormulaFields(table.fields as AirtableFieldDefinition[]);
    for(const field of table.fields)if(field.type==='lookup'||field.type==='rollup'){
      const link=table.fields.find(candidate=>candidate.name===field.options?.linkField);
      if(!link||link.type!=='link')throw new Error('El campo calculado requiere un enlace declarado válido.');
      if(field.type==='lookup'&&!field.options?.targetField)throw new Error('El lookup requiere un campo destino.');
      if((link.options?.targetBaseId??baseId)===baseId&&link.options?.targetTable&&field.options?.targetField){
        const target=byTable.get(link.options.targetTable),name=field.options.targetField;
        if(target&&!target.fields.some(candidate=>candidate.name===name)&&!['id','created_at','updated_at'].includes(name))throw new Error('El campo calculado referencia un campo destino inexistente en el snapshot.');
      }
    }
  }
  return tables.flatMap(table=>table.fields.filter(field=>isVirtualField(field.type)).map(field=>({table,field})));
}

export function importBaseSnapshot(
  deps: { airtable: AirtableEngine; uiStore?: UiStore; allowPrivateWebhooks?: boolean },
  options: ImportBaseOptions,
): ImportBaseResult {
  const { airtable, uiStore } = deps;
  const snapshot = structuredClone(options.snapshot);
  const includeData = options.includeData ?? true;
  const includeViews = options.includeViews ?? true;
  const includeAutomations = options.includeAutomations ?? true;
  const includeComments = options.includeComments ?? true;
  const includeUiPages = options.includeUiPages ?? false;

  const validated = validateSnapshotForImport(deps, snapshot, options);
  const { targetBaseId, mode, orderedTables, warnings } = validated;
  for(const table of orderedTables)for(const field of table.fields)if(field.type==='link'&&field.options?.targetBaseId===snapshot.base.id)field.options.targetBaseId=targetBaseId;

  if(mode==='merge'&&airtable.getBase(targetBaseId)){
    const canonical=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().filter(key=>item[key]!==undefined).map(key=>[key,item[key]])):item);
    for(const table of orderedTables){
      if(!airtable.listTables(targetBaseId).some(current=>current.slug===table.slug))continue;
      const existing=new Map(airtable.getTable(targetBaseId,table.slug).fields.map(field=>[field.name,field]));
      for(const field of table.fields){
        const prior=existing.get(field.name);if(!prior)continue;
        const options=(f:{type:string;options?:Record<string,unknown>})=>f.type==='link'?{...f.options,targetBaseId:f.options?.targetBaseId??targetBaseId,multiple:Boolean(f.options?.multiple),onDelete:f.options?.onDelete??'clear'}:f.options??{};
        if(prior.type!==field.type||canonical(options(prior))!==canonical(options(field)))throw new Error(`Conflicto de esquema en merge: "${table.slug}.${field.name}" tiene un tipo u opciones incompatibles con el snapshot.`);
      }
    }
  }

  const virtualDeclarations=snapshotVirtualDeclarations(orderedTables,targetBaseId);

  if (options.dryRun) {
    const existingBase = airtable.getBase(targetBaseId);
    const existingTables = new Set(
      existingBase ? airtable.listTables(targetBaseId).map((t) => t.slug) : [],
    );
    let tablesCreated = 0;
    let tablesMerged = 0;
    let fieldsAdded = 0;

    for (const t of orderedTables) {
      if (!existingBase || mode === 'replace' || !existingTables.has(t.slug)) {
        tablesCreated++;
        fieldsAdded += t.fields.length;
      } else {
        tablesMerged++;
        const currentFields = new Set(
          airtable.getTable(targetBaseId, t.slug).fields.map((f) => f.name),
        );
        fieldsAdded += t.fields.filter((f) => !currentFields.has(f.name)).length;
      }
    }

    const rowCounts: Record<string, number> = {};
    if (includeData && snapshot.data) {
      for (const [slug, rows] of Object.entries(snapshot.data)) {
        rowCounts[slug] = rows.length;
      }
    }

    return {
      dryRun: true,
      baseId: targetBaseId,
      mode,
      createdBase: !existingBase || (mode === 'replace' && targetBaseId !== 'default'),
      tablesCreated,
      tablesMerged,
      fieldsAdded,
      viewsCreated: includeViews ? snapshot.views.length : 0,
      automationsCreated: includeAutomations ? snapshot.automations.length : 0,
      uiPagesCreated: includeUiPages && uiStore ? (snapshot.uiPages?.length ?? 0) : 0,
      rowsImported: rowCounts,
      totalRowsImported: validated.totalRows,
      commentsImported: includeData && includeComments ? (snapshot.comments?.length ?? 0) : 0,
      warnings,
    };
  }

  return airtable.withAutomationsSuppressed(() =>
    airtable.withTransaction(() => {
    if (mode === 'replace' && airtable.getBase(targetBaseId)) {
      if (targetBaseId === 'default') {
        airtable.withBaseReplacement('default',()=>clearDefaultBaseContents(airtable));
      } else {
        airtable.deleteBase(targetBaseId);
      }
    }

    let createdBase = false;
    if (!airtable.getBase(targetBaseId)) {
      airtable.createBase(
        targetBaseId,
        options.targetBaseName ?? snapshot.base.name,
        snapshot.base.description,
      );
      createdBase = true;
    }

    let tablesCreated = 0;
    let tablesMerged = 0;
    let fieldsAdded = 0;
    const addedFieldsByTable = new Map<string, Set<string>>();
    const createdTablesInPass1 = new Set<string>();

    const importedLinkDefaults:Array<{table:string;field:string;value:unknown}>=[];
    // Pass 1a: Create tables with non-link physical fields (or add missing scalar fields on merge)
    for (const t of orderedTables) {
      const exists = airtable.listTables(targetBaseId).some((cur) => cur.slug === t.slug);
      const scalarPhysical = t.fields.filter((f) => !isVirtualField(f.type) && f.type !== 'link');

      if (!exists) {
        let initialFields: AirtableFieldInput[] = scalarPhysical;
        if (initialFields.length === 0) {
          initialFields = t.fields.filter(
            (f) =>
              f.type === 'link' &&
              f.options?.targetTable &&
              f.options.targetTable !== t.slug &&
              createdTablesInPass1.has(f.options.targetTable),
          );
        }
        // Empty staging schemas still have id/timestamps. Later passes install links/virtuals.

        airtable.createTable({
          baseId: targetBaseId,
          slug: t.slug,
          name: t.name,
          description: t.description,
          primaryField: t.primaryField,
          fields: initialFields.map(f=>{if(f.type!=='link'||f.defaultValue===undefined)return f;importedLinkDefaults.push({table:t.slug,field:f.name,value:f.defaultValue});const {defaultValue,...schema}=f;return schema;}),
        });
        createdTablesInPass1.add(t.slug);
        tablesCreated++;
        fieldsAdded += initialFields.length;
        addedFieldsByTable.set(t.slug, new Set(initialFields.map((f) => f.name)));
      } else {
        tablesMerged++;
        const currentTable = airtable.getTable(targetBaseId, t.slug);
        const currentByName = new Map(currentTable.fields.map((f) => [f.name, f]));
        const tracked = new Set<string>();
        createdTablesInPass1.add(t.slug);

        for (const f of scalarPhysical) {
          const existingField = currentByName.get(f.name);
          if (existingField) {
            if (existingField.type !== f.type) {
              throw new Error(
                `Conflicto de esquema en merge: "${t.slug}.${f.name}" existe como "${existingField.type}" pero el snapshot declara "${f.type}".`,
              );
            }
            continue;
          }
          airtable.addField(targetBaseId, t.slug, f);
          tracked.add(f.name);
          fieldsAdded++;
        }
        addedFieldsByTable.set(t.slug, tracked);
      }
    }

    // Pass 1b: Add remaining link fields (supports mutual cycles & self-links)
    for (const t of orderedTables) {
      const added = addedFieldsByTable.get(t.slug)!;
      const existingByName = new Map(
        airtable.getTable(targetBaseId, t.slug).fields.map((f) => [f.name, f]),
      );
      for (const f of t.fields) {
        if (f.type !== 'link' || added.has(f.name)) continue;
        const existingField = existingByName.get(f.name);
        if (existingField) {
          if (existingField.type !== 'link') {
            throw new Error(
              `Conflicto de esquema en merge: "${t.slug}.${f.name}" existe como "${existingField.type}" y no como "link".`,
            );
          }
          added.add(f.name);
          continue;
        }
        if(f.defaultValue!==undefined)importedLinkDefaults.push({table:t.slug,field:f.name,value:f.defaultValue});
        const {defaultValue:deferredDefault,...linkSchema}=f;
        airtable.addField(targetBaseId, t.slug, linkSchema);
        added.add(f.name);
        fieldsAdded++;
      }
    }

    // Pass 1c: declare virtual metadata together, then validate the complete schema atomically.
    // This supports lookup/formula targets through self-links without artificial scalar fields.
    const virtualAdditions:Array<{tableSlug:string;field:AirtableFieldInput}>=[];
    for(const {table,field} of virtualDeclarations){
      const added=addedFieldsByTable.get(table.slug)!;if(added.has(field.name))continue;
      const existing=airtable.getTable(targetBaseId,table.slug).fields.find(candidate=>candidate.name===field.name);
      if(existing){if(existing.type!==field.type)throw new Error(`Conflicto de esquema en merge: "${table.slug}.${field.name}".`);}
      else{virtualAdditions.push({tableSlug:table.slug,field});fieldsAdded++;}
      added.add(field.name);
    }
    airtable.addVirtualFieldDefinitions(targetBaseId,virtualAdditions);

    // Pass 2a: Import records in topological order, tracking oldId -> newId
    const idMap = new Map<string, Map<string, string>>();
    const processedTables = new Set<string>();
    const linksByTable = buildLinksByTable(orderedTables);
    const deferredLinks: Array<{
      tableSlug: string;
      newRowId: string | number;
      pendingFields: Array<{
        fieldName: string;
        targetTable: string;
        multiple: boolean;
        rawValue: unknown;
      }>;
    }> = [];
    const rowsImported: Record<string, number> = {};
    let totalRowsImported = 0;

    if (includeData && snapshot.data) {
      for (const t of orderedTables) {
        const tableRows = snapshot.data[t.slug] ?? [];
        const tableIdMap = new Map<string, string>();
        idMap.set(t.slug, tableIdMap);

        const physicalNames = new Set(
          t.fields.filter((f) => !isVirtualField(f.type)).map((f) => f.name),
        );
        const linkDefs = linksByTable.get(t.slug)!;
        let insertedCount = 0;

        for (let rowIdx = 0; rowIdx < tableRows.length; rowIdx++) {
          const srcRow = tableRows[rowIdx];
          const oldId =
            srcRow.id !== undefined && srcRow.id !== null ? snapshotId(srcRow.id) : undefined;
          const createPayload: Record<string, unknown> = {};
          const rowDeferred: Array<{
            fieldName: string;
            targetTable: string;
            multiple: boolean;
            rawValue: unknown;
          }> = [];

          for (const fname of physicalNames) {
            if (!Object.prototype.hasOwnProperty.call(srcRow, fname)) continue;
            const rawVal = srcRow[fname];
            const linkMeta = linkDefs.get(fname);

            if (!linkMeta) {
              createPayload[fname] = hydratedFieldInput(t.fields.find(f=>f.name===fname)!.type,rawVal);
              continue;
            }

            if (linkMeta.targetTable !== t.slug && processedTables.has(linkMeta.targetTable)) {
              createPayload[fname] = remapLinkValue(
                rawVal,
                linkMeta.multiple,
                idMap.get(linkMeta.targetTable),
                mode === 'merge',
                `"${t.slug}[${rowIdx}].${fname}"`,
              );
            } else if (rawVal !== null && rawVal !== undefined) {
              if (linkMeta.required) {
                throw new Error(
                  `El campo obligatorio "${t.slug}.${fname}" forma parte de un ciclo o auto-enlace y no puede diferirse durante la importación.`,
                );
              }
              rowDeferred.push({
                fieldName: fname,
                targetTable: linkMeta.targetTable,
                multiple: linkMeta.multiple,
                rawValue: rawVal,
              });
            }
          }

          const created = airtable.createRecord(targetBaseId, t.slug, createPayload);
          const newIdStr = String(created.row.id);
          if (oldId !== undefined) {
            tableIdMap.set(oldId, newIdStr);
          }
          if (rowDeferred.length > 0) {
            deferredLinks.push({
              tableSlug: t.slug,
              newRowId: created.row.id as string | number,
              pendingFields: rowDeferred,
            });
          }
          insertedCount++;
          totalRowsImported++;
        }

        processedTables.add(t.slug);
        rowsImported[t.slug] = insertedCount;
      }

      // Pass 2b: Apply deferred cyclic & self-link patches now that all rows exist
      for (const item of deferredLinks) {
        const updates: Record<string, unknown> = {};
        for (const pending of item.pendingFields) {
          updates[pending.fieldName] = remapLinkValue(
            pending.rawValue,
            pending.multiple,
            idMap.get(pending.targetTable),
            mode === 'merge',
            `"${item.tableSlug}#${item.newRowId}.${pending.fieldName}"`,
          );
        }
        airtable.updateRecord(targetBaseId, item.tableSlug, item.newRowId, updates);
      }
    }

    // Resolve only typed record identities, never arbitrary numbers/text/JSON values.
    const remapId=(table:string,value:unknown):unknown=>{
      if(value===null||value===undefined)return value;
      if(typeof value==='string'&&value.includes('{{'))return value;
      const mapped=idMap.get(table)?.get(snapshotId(value));
      if(mapped!==undefined)return mapped;
      if(mode==='merge')return value;
      throw new Error(`Referencia literal no resoluble: ${table}/${String(value)}. Se revierte la importación.`);
    };
    const referenceTable=(table:string,column:string):string|undefined=>{
      if(column==='id')return table;
      const field=snapshot.tables.find(t=>t.slug===table)?.fields.find(f=>f.name===column);
      if(field?.type!=='link'||!field.options?.targetTable)return;
      if(field.options.targetBaseId&&field.options.targetBaseId!==snapshot.base.id&&field.options.targetBaseId!==targetBaseId)return;
      return field.options.targetTable;
    };
    const remapData=(table:string,data:Record<string,unknown>):Record<string,unknown>=>Object.fromEntries(Object.entries(data).map(([column,value])=>{
      const target=referenceTable(table,column);if(!target)return[column,value];
      const field=snapshot.tables.find(t=>t.slug===table)?.fields.find(f=>f.name===column);
      if(field?.type==='link'&&value!==null&&value!==undefined){
        const multiple=!!field.options?.multiple,ids=normalizeLinkIds(value,multiple);
        if(typeof value==='string'&&value.includes('{{')&&ids.length===1&&ids[0]===value.trim()){
          if(multiple&&value.trim().startsWith('['))throw new Error('Referencia de enlace ambigua: usa un arreglo JSON válido con plantillas entre comillas o una plantilla completa.');
          return[column,value];
        }
        if(!multiple&&ids.length>1)throw new Error('Un enlace simple no admite varios destinos.');
        const mapped=ids.map(id=>remapId(target,id));return[column,multiple?mapped:mapped[0]??null];
      }
      return[column,Array.isArray(value)?value.map(v=>remapId(target,v)):remapId(target,value)];
    }));
    const remapFilters=(table:string,filters:typeof snapshot.views[number]['filters'])=>filters.map(filter=>{
      const target=referenceTable(table,filter.column);if(!target)return filter;
      if(['is_null','is_not_null'].includes(filter.operator))return filter;
      if(!['eq','neq','in','not_in'].includes(filter.operator))throw new Error(`Filtro ambiguo sobre identidad ${table}.${filter.column}: ${filter.operator}`);
      const field=snapshot.tables.find(t=>t.slug===table)?.fields.find(f=>f.name===filter.column);
      const mapValue=(value:unknown):unknown=>{
        if(field?.type==='link'&&field.options?.multiple&&typeof value==='string'&&value.trim().startsWith('[')){
          const parsed:unknown=JSON.parse(value);if(!Array.isArray(parsed))throw new Error('Filtro de enlace múltiple ambiguo.');
          return JSON.stringify(normalizeLinkIds(value,true).map(id=>remapId(target,id)));
        }
        return Array.isArray(value)?value.map(id=>remapId(target,id)):remapId(target,value);
      };
      const value=['in','not_in'].includes(filter.operator)&&Array.isArray(filter.value)?filter.value.map(mapValue):mapValue(filter.value);
      return {...filter,value};
    });

    for(const item of importedLinkDefaults)airtable.updateField(targetBaseId,item.table,item.field,{defaultValue:remapData(item.table,{[item.field]:item.value})[item.field]});

    // Pass 3a: Views
    let viewsCreated = 0;
    const viewIdMap = new Map<string, string>();
    if (includeViews && snapshot.views.length > 0) {
      const existingViews = airtable.listViews(targetBaseId);
      for (const v of snapshot.views) {
        const duplicate = existingViews.find(
          (ev) => ev.tableSlug === v.tableSlug && ev.name === v.name,
        );
        if (duplicate) {
          if (v.id) viewIdMap.set(v.id, duplicate.id);
          warnings.push(`Vista "${v.name}" en "${v.tableSlug}" ya existía; se reutiliza.`);
          continue;
        }
        const createdView = airtable.createView({
          baseId: targetBaseId,
          tableSlug: v.tableSlug,
          name: v.name,
          type: v.type,
          filters: remapFilters(v.tableSlug,v.filters),
          sorts: v.sorts,
          visibleFields: v.visibleFields,
          groupBy: v.groupBy,
        });
        if (v.id) {
          viewIdMap.set(v.id, createdView.id);
        }
        viewsCreated++;
      }
    }

    // Pass 3b: Comments
    let commentsImported = 0;
    if (includeData && includeComments && snapshot.comments) {
      for (const c of snapshot.comments) {
        const oldRowId = snapshotId(c.rowId);
        const mappedRowId =
          idMap.get(c.tableSlug)?.get(oldRowId) ?? (mode === 'merge' ? oldRowId : undefined);
        if (mappedRowId === undefined) {
          throw new Error(
            `Comentario colgante en "${c.tableSlug}" para rowId "${oldRowId}" no encontrado entre las filas importadas.`,
          );
        }
        airtable.addComment(targetBaseId, c.tableSlug, mappedRowId, c.author, c.body);
        commentsImported++;
      }
    }

    // Pass 3c: HTMX UI Pages
    let uiPagesCreated = 0;
    if (includeUiPages && uiStore && snapshot.uiPages) {
      for (const p of snapshot.uiPages) {
        const targetSlug = `${options.uiSlugPrefix ?? ''}${p.slug}`;
        const existingPage = uiStore.getPageBySlug(targetSlug);
        if (existingPage) {
          if (mode === 'merge') {
            warnings.push(`Página UI "${targetSlug}" ya existe; se omite en merge.`);
            continue;
          }
          throw new Error(
            `El slug UI "${targetSlug}" ya existe. Indica uiSlugPrefix (ej. "clone-") para evitar colisiones.`,
          );
        }

        const mappedViewId = p.viewId ? (viewIdMap.get(p.viewId) ?? undefined) : undefined;
        if (p.type === 'form') {
          uiStore.createForm({
            slug: targetSlug,
            title: p.title,
            description: p.description,
            baseId: targetBaseId,
            table: p.tableSlug,
            fields: (p.fields ?? [{ name: 'id' }]).map(field=>({...field,...('defaultValue' in field?{defaultValue:remapData(p.tableSlug,{[field.name]:field.defaultValue})[field.name]}:{})})),
            hiddenDefaults: remapData(p.tableSlug,p.hiddenDefaults ?? {}),
            accessMode: p.accessMode === 'authenticated' ? 'authenticated' : 'public_submit',
            allowedUsers: p.allowedUsers ?? [],
            allowedRoles: p.allowedRoles ?? [],
            honeypot: p.honeypot ?? true,
            submitLabel: p.submitLabel ?? 'Enviar',
            successMessage: p.successMessage ?? 'Registro guardado correctamente.',
            redirectUrl: p.redirectUrl,
            theme: p.theme ?? { mode: 'dark', accent: '#f38020' },
            enabled: p.enabled ?? true,
          });
        } else {
          uiStore.createPage({
            type: p.type,
            slug: targetSlug,
            title: p.title,
            description: p.description,
            baseId: targetBaseId,
            table: p.tableSlug,
            viewId: mappedViewId,
            visibleFields: p.visibleFields,
            groupBy: p.groupBy,
            forcedFilters: remapFilters(p.tableSlug,p.forcedFilters ?? []),
            sorts: p.sorts ?? [],
            accessMode: p.accessMode === 'authenticated' ? 'authenticated' : 'public_read',
            allowedUsers: p.allowedUsers ?? [],
            allowedRoles: p.allowedRoles ?? [],
            allowCreate: p.allowCreate ?? false,
            allowUpdate: p.allowUpdate ?? false,
            allowDelete: p.allowDelete ?? false,
            liveSse: p.liveSse ?? true,
            pageSize: p.pageSize ?? 25,
            theme: p.theme ?? { mode: 'dark', accent: '#f38020' },
            enabled: p.enabled ?? true,
          });
        }
        uiPagesCreated++;
      }
    }

    // Pass 4: Automations (registered after data import so triggers do not fire on historical rows)
    let automationsCreated = 0;
    if (includeAutomations && snapshot.automations.length > 0) {
      const existingAutomations = new Set(
        airtable.automations.listAutomations(targetBaseId).map((a) => a.name),
      );
      for (const auto of snapshot.automations) {
        if (existingAutomations.has(auto.name)) {
          warnings.push(`Automatización "${auto.name}" ya existe en "${targetBaseId}"; se omite.`);
          continue;
        }
        const remappedActions: AutomationAction[] = auto.actions.map((act) => {
          if (act.type === 'webhook') return act;
          const remappedBase =
            act.baseId === undefined || act.baseId === snapshot.base.id
              ? targetBaseId
              : act.baseId;
          return {
            ...act,
            ...(remappedBase===targetBaseId?{
              ...('rowId' in act&&act.rowId!==undefined?{rowId:remapId(act.table??auto.trigger.table,act.rowId) as string|number}:{}),
              ...('data' in act?{data:remapData(act.table,act.data)}:{}),
            }:{}),
            baseId: remappedBase,
          };
        });
        airtable.automations.createAutomation({
          baseId: targetBaseId,
          name: auto.name,
          enabled: auto.enabled,
          trigger: {...auto.trigger,filters:remapFilters(auto.trigger.table,auto.trigger.filters??[])},
          actions: remappedActions,
          maxDepth: auto.maxDepth,
        });
        automationsCreated++;
      }
    }

    return {
      dryRun: false,
      baseId: targetBaseId,
      mode,
      createdBase,
      tablesCreated,
      tablesMerged,
      fieldsAdded,
      viewsCreated,
      automationsCreated,
      uiPagesCreated,
      rowsImported,
      totalRowsImported,
      commentsImported,
      warnings,
    };
    }),
  );
}
