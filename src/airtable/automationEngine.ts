import { getTrash, protectDeletion } from '../db/trashStore.js';
import { randomUUID } from 'node:crypto';
import type { DbEventRecord } from '../types.js';
import type { SqlDriver } from '../db/sqlDriver.js';
import { matchesEventSubscription } from '../events/filterEngine.js';
import {
  dispatchSignedWebhook,
  signWebhookPayload,
  validateWebhookUrl,
} from '../events/webhookDispatcher.js';
import type { EventHub } from '../events/eventHub.js';
import type {
  AirtableAutomation,
  AutomationAction,
  AutomationRun,
  AutomationTrigger,
} from './types.js';

export interface AutomationHost {
  currentEventDepth?: () => number;
  createRecord(
    baseId: string,
    tableSlug: string,
    data: Record<string, unknown>,
  ): { row: Record<string, unknown>; event: DbEventRecord };
  updateRecord(
    baseId: string,
    tableSlug: string,
    id: string | number,
    data: Record<string, unknown>,
  ): { row: Record<string, unknown>; event: DbEventRecord };
  deleteRecord(
    baseId: string,
    tableSlug: string,
    id: string | number,
  ): { deleted: boolean };
  addComment(
    baseId: string,
    tableSlug: string,
    rowId: string | number,
    author: string,
    body: string,
  ): unknown;
}

interface RawAutomationRow extends Record<string, unknown> {
  id: string;
  base_id: string;
  name: string;
  enabled: number;
  trigger_json: string;
  actions_json: string;
  max_depth: number;
  created_at: string;
  updated_at: string;
}

interface RawAutomationRunRow extends Record<string, unknown> {
  id: string;
  automation_id: string;
  event_id: string;
  status: string;
  depth: number;
  actions_executed: number;
  error: string | null;
  details_json: string | null;
  executed_at: string;
}

export interface TemplateContext {
  after: Record<string, unknown> | null;
  before: Record<string, unknown> | null;
  event: {
    eventId: string;
    operation: string;
    table: string;
    rowId: string;
    timestamp: string;
  };
  now: string;
}

function getByPath(ctx: TemplateContext, path: string): unknown {
  const parts = path.trim().split('.');
  let current: unknown = ctx;
  for (const part of parts) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      !Object.hasOwn(current, part)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function resolveTemplateValue(value: unknown, ctx: TemplateContext): unknown {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{([^}]+)\}\}$/.exec(value.trim());
    if (exactMatch) {
      const resolved = getByPath(ctx, exactMatch[1]);
      return resolved === undefined ? null : resolved;
    }
    return value.replace(/\{\{([^}]+)\}\}/g, (_m, path: string) => {
      const resolved = getByPath(ctx, path);
      if (resolved === null || resolved === undefined) return '';
      if (typeof resolved === 'object') return JSON.stringify(resolved);
      return String(resolved);
    });
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateValue(item, ctx));
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveTemplateValue(v, ctx);
    }
    return out;
  }

  return value;
}

export class AutomationEngine {
  private currentDepth = 0;

  constructor(
    private readonly driver: SqlDriver,
    private readonly hub: EventHub,
    private readonly host: AutomationHost,
    private readonly onError?: (error: Error) => void,
  ) { protectDeletion(this, driver, 'deleteAutomation', 'automation'); }

  private parseAutomationRow(raw: RawAutomationRow): AirtableAutomation {
    return {
      id: raw.id,
      baseId: raw.base_id,
      name: raw.name,
      enabled: Boolean(raw.enabled),
      trigger: JSON.parse(raw.trigger_json) as AutomationTrigger,
      actions: JSON.parse(raw.actions_json) as AutomationAction[],
      maxDepth: Number(raw.max_depth),
      resourceUri: `sqlite://automations/${raw.id}/runs`,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private parseRunRow(raw: RawAutomationRunRow): AutomationRun {
    return {
      id: raw.id,
      automationId: raw.automation_id,
      eventId: raw.event_id,
      status: raw.status as AutomationRun['status'],
      depth: Number(raw.depth),
      actionsExecuted: Number(raw.actions_executed),
      error: raw.error ?? undefined,
      details: raw.details_json
        ? (JSON.parse(raw.details_json) as Record<string, unknown>)
        : undefined,
      executedAt: raw.executed_at,
    };
  }

  createAutomation(input: {
    baseId: string;
    name: string;
    enabled?: boolean;
    trigger: AutomationTrigger;
    actions: AutomationAction[];
    maxDepth?: number;
  }): AirtableAutomation {
    const baseExists = this.driver.get<{ id: string }>(
      `SELECT "id" FROM "_mcp_bases" WHERE "id" = ?`,
      input.baseId,
    );
    if (!baseExists) {
      throw new Error(`La base "${input.baseId}" no existe.`);
    }

    if (input.trigger.table !== '*') {
      const triggerTable = this.driver.get<{ id: string }>(
        `SELECT "id" FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
        input.baseId,
        input.trigger.table,
      );
      if (!triggerTable) {
        throw new Error(
          `La tabla trigger "${input.trigger.table}" no existe en la base "${input.baseId}".`,
        );
      }
    }

    for (const action of input.actions) {
      if (
        action.type === 'create_record' ||
        action.type === 'update_record' ||
        action.type === 'delete_record' ||
        (action.type === 'add_comment' && action.table)
      ) {
        const targetBase = action.baseId ?? input.baseId;
        const targetSlug = action.table!;
        const targetTable = this.driver.get<{ id: string }>(
          `SELECT "id" FROM "_mcp_tables" WHERE "base_id" = ? AND "slug" = ?`,
          targetBase,
          targetSlug,
        );
        if (!targetTable) {
          throw new Error(
            `La tabla destino "${targetSlug}" de la acción "${action.type}" no existe en la base "${targetBase}".`,
          );
        }
      } else if (action.type === 'webhook') {
        if(!this.hub.supportsManagedWebhooks)throw new Error('Las acciones webhook requieren el runtime Node.');
        validateWebhookUrl(action.url, {
          allowPrivate: this.hub.allowPrivateWebhooks,
        });
      }
    }

    const id = `auto_${randomUUID()}`;
    const now = new Date().toISOString();
    const maxDepth = Math.min(Math.max(input.maxDepth ?? 5, 1), 20);
    this.driver.run(
      `INSERT INTO "_mcp_automations" (
        "id", "base_id", "name", "enabled", "trigger_json",
        "actions_json", "max_depth", "created_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.baseId,
      input.name,
      input.enabled === false ? 0 : 1,
      JSON.stringify(input.trigger),
      JSON.stringify(input.actions),
      maxDepth,
      now,
      now,
    );

    this.hub.notifyResourcesListChanged();
    return this.getAutomation(id)!;
  }

  getAutomation(id: string): AirtableAutomation | null {
    const row = this.driver.get<RawAutomationRow>(
      `SELECT * FROM "_mcp_automations" WHERE "id" = ?`,
      id,
    );
    return row ? this.parseAutomationRow(row) : null;
  }

  listAutomations(baseId?: string): AirtableAutomation[] {
    const rows = baseId
      ? this.driver.all<RawAutomationRow>(
          `SELECT * FROM "_mcp_automations" WHERE "base_id" = ? ORDER BY "created_at" ASC`,
          baseId,
        )
      : this.driver.all<RawAutomationRow>(
          `SELECT * FROM "_mcp_automations" ORDER BY "created_at" ASC`,
        );
    return rows.map((r) => this.parseAutomationRow(r));
  }

  toggleAutomation(id: string, enabled: boolean): AirtableAutomation {
    const existing = this.getAutomation(id);
    if (!existing) {
      throw new Error(`Automation "${id}" does not exist.`);
    }
    this.driver.run(
      `UPDATE "_mcp_automations" SET "enabled" = ?, "updated_at" = ? WHERE "id" = ?`,
      enabled ? 1 : 0,
      new Date().toISOString(),
      id,
    );
    return this.getAutomation(id)!;
  }

  deleteAutomation(id: string): boolean {
    const deleted = this.driver.transaction(() => {
      this.driver.run(
        `DELETE FROM "_mcp_automation_runs" WHERE "automation_id" = ?`,
        id,
      );
      const info = this.driver.run(
        `DELETE FROM "_mcp_automations" WHERE "id" = ?`,
        id,
      );
      return Number(info.changes) > 0;
    });
    if (deleted) {
      this.hub.notifyResourcesListChanged();
    }
    return deleted;
  }

  private pruneRuns(automationId: string, maxRuns = 1_000): void {
    const keep = Math.max(maxRuns, 1);
    const cutoff = this.driver.get<{ id: string; executed_at: string }>(
      `SELECT "id", "executed_at" FROM "_mcp_automation_runs"
       WHERE "automation_id" = ?
       ORDER BY "executed_at" DESC, "rowid" DESC
       LIMIT 1 OFFSET ?`,
      automationId,
      keep - 1,
    );
    if (cutoff) {
      this.driver.run(
        `DELETE FROM "_mcp_automation_runs"
         WHERE "automation_id" = ? AND "executed_at" < ?`,
        automationId,
        cutoff.executed_at,
      );
    }
  }

  listRuns(automationId: string, limit = 50): AutomationRun[] {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.driver.all<RawAutomationRunRow>(
      `SELECT * FROM "_mcp_automation_runs"
       WHERE "automation_id" = ?
       ORDER BY "executed_at" DESC
       LIMIT ?`,
      automationId,
      safeLimit,
    );
    return rows.map((r) => this.parseRunRow(r));
  }

  private recordRun(
    automation: AirtableAutomation,
    eventId: string,
    status: AutomationRun['status'],
    depth: number,
    actionsExecuted: number,
    error?: string,
    details?: Record<string, unknown>,
  ): AutomationRun {
    const id = `run_${randomUUID()}`;
    const executedAt = new Date().toISOString();
    this.driver.run(
      `INSERT INTO "_mcp_automation_runs" (
        "id", "automation_id", "event_id", "status", "depth",
        "actions_executed", "error", "details_json", "executed_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      automation.id,
      eventId,
      status,
      depth,
      actionsExecuted,
      error ?? null,
      details ? JSON.stringify(details) : null,
      executedAt,
    );

    this.pruneRuns(automation.id);
    this.hub.notifyResourceUpdated(automation.resourceUri);
    return {
      id,
      automationId: automation.id,
      eventId,
      status,
      depth,
      actionsExecuted,
      error,
      details,
      executedAt,
    };
  }

  handleDbEvent(
    baseId: string,
    tableSlug: string,
    event: DbEventRecord,
    hydratedBefore: Record<string, unknown> | null,
    hydratedAfter: Record<string, unknown> | null,
  ): void {
    const automations = this.listAutomations(baseId).filter((a) => a.enabled);
    if (automations.length === 0) return;

    const normalizedEvent: DbEventRecord = {
      ...event,
      table: tableSlug,
      before: hydratedBefore ?? event.before,
      after: hydratedAfter ?? event.after,
    };

    const ctx: TemplateContext = {
      after: normalizedEvent.after,
      before: normalizedEvent.before,
      event: {
        eventId: event.eventId,
        operation: event.operation,
        table: tableSlug,
        rowId: event.rowId,
        timestamp: event.timestamp,
      },
      now: new Date().toISOString(),
    };

    for (const automation of automations) {
      const matched = matchesEventSubscription(
        {
          table: automation.trigger.table,
          operations: automation.trigger.operations,
          filters: automation.trigger.filters ?? [],
          changedFields: automation.trigger.changedFields,
          matchTarget: automation.trigger.matchTarget ?? 'after',
        },
        normalizedEvent,
      );

      if (!matched) {
        continue;
      }

      const nextDepth = Math.max(this.currentDepth, (this.host.currentEventDepth?.() ?? 0)) + 1;
      if (nextDepth > automation.maxDepth) {
        this.recordRun(
          automation,
          event.eventId,
          'skipped_depth',
          nextDepth,
          0,
          `Max cascade depth (${automation.maxDepth}) exceeded`,
        );
        continue;
      }

      this.currentDepth = nextDepth;
      let actionsExecuted = 0;
      const pendingWebhooks: Array<() => Promise<void>> = [];
      try {
        for (const action of automation.actions) {
          this.executeAction(
            automation,
            action,
            baseId,
            tableSlug,
            event.rowId,
            ctx,
            pendingWebhooks,
          );
          actionsExecuted++;
        }
        const run = this.recordRun(
          automation,
          event.eventId,
          'success',
          nextDepth,
          actionsExecuted,
        );
        for (const webhookTask of pendingWebhooks) {
          this.hub.enqueueWebhookTask(async () => {
            try {
              await webhookTask();
            } catch (err) {
              const error = err instanceof Error ? err : new Error(String(err));
              try {
                this.driver.run(
                  `UPDATE "_mcp_automation_runs" SET "status" = 'error', "error" = ? WHERE "id" = ?`,
                  error.message,
                  run.id,
                );
                this.hub.notifyResourceUpdated(automation.resourceUri);
              } catch {
                // Ignore DB write failures during async cleanup/teardown
              }
              this.onError?.(error);
            }
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.recordRun(
          automation,
          event.eventId,
          'error',
          nextDepth,
          actionsExecuted,
          message,
        );
        this.onError?.(err instanceof Error ? err : new Error(message));
      } finally {
        this.currentDepth = nextDepth - 1;
      }
    }
  }

  private executeAction(
    automation: AirtableAutomation,
    action: AutomationAction,
    sourceBaseId: string,
    sourceTable: string,
    sourceRowId: string,
    ctx: TemplateContext,
    pendingWebhooks: Array<() => Promise<void>>,
  ): void {
    switch (action.type) {
      case 'create_record': {
        const targetBase = action.baseId ?? sourceBaseId;
        const data = resolveTemplateValue(action.data, ctx) as Record<string, unknown>;
        this.host.createRecord(targetBase, action.table, data);
        break;
      }
      case 'update_record': {
        const targetBase = action.baseId ?? sourceBaseId;
        const rowId = resolveTemplateValue(action.rowId, ctx) as string | number;
        const data = resolveTemplateValue(action.data, ctx) as Record<string, unknown>;
        this.host.updateRecord(targetBase, action.table, rowId, data);
        break;
      }
      case 'delete_record': {
        const targetBase = action.baseId ?? sourceBaseId;
        const rowId = resolveTemplateValue(action.rowId, ctx) as string | number;
        this.host.deleteRecord(targetBase, action.table, rowId);
        break;
      }
      case 'add_comment': {
        const targetBase = action.baseId ?? sourceBaseId;
        const targetTable = action.table ?? sourceTable;
        const rowId =
          action.rowId !== undefined
            ? (resolveTemplateValue(action.rowId, ctx) as string | number)
            : sourceRowId;
        const body = String(resolveTemplateValue(action.body, ctx));
        this.host.addComment(targetBase, targetTable, rowId, action.author, body);
        break;
      }
      case 'webhook': {
        const payload = action.payload
          ? resolveTemplateValue(action.payload, ctx)
          : {
              automationId: automation.id,
              automationName: automation.name,
              event: ctx.event,
              before: ctx.before,
              after: ctx.after,
            };
        const timestamp = new Date().toISOString();
        const body = JSON.stringify(payload);
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-mcp-automation-id': automation.id,
          'x-mcp-event-id': ctx.event.eventId,
          'x-mcp-timestamp': timestamp,
        };
        if (action.secret) {
          headers['x-mcp-signature'] = `sha256=${signWebhookPayload(
            action.secret,
            timestamp,
            body,
          )}`;
        }
        pendingWebhooks.push(() =>
          dispatchSignedWebhook(action.url, body, headers, {
            allowPrivate: this.hub.allowPrivateWebhooks,
            timeoutMs: 5000,
          }),
        );
        break;
      }
    }
  }
}
