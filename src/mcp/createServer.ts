import {attachChatTools} from './chatTools.js';
import {attachApiTools} from './apiTools.js';
import { attachVaultTools } from './vaultTools.js';
import { isVaultReference } from '../vault/vaultClient.js';
import { attachUserAdminSurface } from './userAdminSurface.js';
import { attachWebhookTools } from './webhookTools.js';
import type {NavigationStreams} from './navigationStreams.js';
import { attachSavedViews } from './savedViews.js';
import { attachListQueries } from './listQueries.js';
import { attachEntryForms } from './entryForms.js';
import { attachRecoveryTools } from './recoveryTools.js';
import * as z from 'zod/v4';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import {
  ColumnDefinitionSchema,
  CrudOperationSchema,
  FilterConditionSchema,
  MatchTargetSchema,
  OrderBySchema,
  encodeCursor,
} from '../types.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { EventHub } from '../events/eventHub.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import {
  assertPermission,
  canPerform,
  canReadPhysicalTable,
  hasUnrestrictedTableScope,
  ROOT_ADMIN_PRINCIPAL,
  type AuthPrincipal,
} from '../auth/authTypes.js';
import { getActivePrincipal } from '../auth/authContext.js';
import type { AuthStore } from '../auth/authStore.js';
import { extractSqlReferencedTables, isPragmaTableListQuery } from '../db/sqlSafety.js';
import { attachAuthTools } from './authTools.js';
import { attachEventsExtension } from './eventsExtension.js';
import { attachAirtableSurface } from './airtableTools.js';
import { attachUiSurface } from './uiTools.js';
import { attachAppSurface } from './appSurface.js';
import { attachListPresentation } from './listPresentation.js';
import { attachRecordPresentation } from './recordPresentation.js';
import { attachContentSurface } from './contentSurface.js';
import type { UiStore } from '../ui/uiStore.js';
import { validateWebhookUrl } from '../events/webhookDispatcher.js';

function jsonResult<T extends Record<string, unknown>>(output: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(output, null, 2),
      },
    ],
    structuredContent: output,
  };
}

export interface CreateSqliteMcpServerOptions {
  runtime?: 'node'|'worker';
  trackLiveServer?: boolean;
  navigationStreams?: NavigationStreams;
  airtable?: AirtableEngine;
  authStore?: AuthStore;
  uiStore?: UiStore;
  principal?: AuthPrincipal;
}

export function createSqliteMcpServer(
  store: SqliteStoreCore,
  hub: EventHub,
  options?: CreateSqliteMcpServerOptions,
): McpServer {
  const getPrincipal = (): AuthPrincipal => {
    const original = options?.principal ?? getActivePrincipal(ROOT_ADMIN_PRINCIPAL);
    const current = store.currentPrincipal(original);
    if (!current) throw new Error('Credencial revocada o expirada.');
    return original.resolveCurrent ? {...current,resolveCurrent:original.resolveCurrent} : current;
  };

  const mcp = new McpServer(
    {
      name: 'agentbase',
      version: '1.0.0',
    },
    {
      capabilities: {
        resources: {
          subscribe: true,
          listChanged: true,
        },
        tools: {
          listChanged: true,
        },
      },
    },
  );

  // Legacy 2025 resources/subscribe handlers (supported only on stateful stdio transport)
  const legacySubscriptions = new Set<string>();
  let usedLegacySubscribe = false;
  mcp.server.setRequestHandler('resources/subscribe', async (req) => {
    if (!options?.trackLiveServer) {
      throw new Error(
        'Legacy 2025 resources/subscribe is not supported in stateless HTTP mode; use MCP 2026-07-28 subscriptions/listen or SEP-3415 events/stream.',
      );
    }
    usedLegacySubscribe = true;
    legacySubscriptions.add(req.params.uri);
    return {};
  });
  mcp.server.setRequestHandler('resources/unsubscribe', async (req) => {
    if (!options?.trackLiveServer) {
      throw new Error(
        'Legacy 2025 resources/unsubscribe is not supported in stateless HTTP mode; use MCP 2026-07-28 subscriptions/listen or SEP-3415 events/stream.',
      );
    }
    usedLegacySubscribe = true;
    legacySubscriptions.delete(req.params.uri);
    return {};
  });

  if(options?.runtime!=='worker') {
  attachAppSurface(mcp, store, getPrincipal, options?.airtable, options?.navigationStreams?.origin);
  if(options?.navigationStreams)mcp.registerTool('agentbase_navigation_connect',{title:'Conectar navegación en vivo',description:'Canal SSE de metadatos de navegación para la UI; no crea ni modifica suscripciones de datos.',inputSchema:z.object({}),annotations:{readOnlyHint:true,destructiveHint:false},_meta:{ui:{visibility:['app']}}},async()=>({content:[],structuredContent:{transport:'sse'},_meta:{navigationStream:options.navigationStreams!.issue(getPrincipal())}}));
  attachEntryForms(mcp, store, getPrincipal, options?.airtable);
  attachSavedViews(mcp, store, hub, getPrincipal, options?.airtable);
  attachListQueries(mcp, store, getPrincipal, options?.airtable);
  attachListPresentation(mcp, store, hub, getPrincipal, options?.airtable);
  attachRecordPresentation(mcp, store, hub, getPrincipal, options?.airtable);
  attachRecoveryTools(mcp, store, hub, getPrincipal, options?.airtable);
  attachWebhookTools(mcp, store, hub, getPrincipal, options?.airtable, options?.authStore, options?.navigationStreams?.origin);

  }
  // SEP-3415 Events Extension (io.modelcontextprotocol/events)
  attachEventsExtension(mcp, store, hub, getPrincipal);
  if(options?.runtime!=='worker')attachChatTools(mcp,store,hub,options?.authStore,getPrincipal);

  // Gestión de usuarios y permisos (auth_*)
  attachAuthTools(mcp, options?.authStore, getPrincipal);
  if(options?.runtime!=='worker') attachVaultTools(mcp, store, hub, getPrincipal, options?.airtable, options?.authStore, options?.navigationStreams?.origin);
  if(options?.airtable&&options.runtime!=='worker')attachApiTools(mcp,store,options.airtable,hub,options.authStore,getPrincipal);
  if (options?.authStore && options?.runtime!=='worker') attachUserAdminSurface(mcp, store, options.authStore, getPrincipal);

  // Capa Airtable Headless (si se provee AirtableEngine)
  if (options?.airtable) {
    if(options.runtime!=='worker') attachContentSurface(mcp, store, hub, getPrincipal, options.airtable, options.navigationStreams?.origin);
    attachAirtableSurface(mcp, options.airtable, getPrincipal, {
      uiStore: options.uiStore,
      allowPrivateWebhooks: hub.allowPrivateWebhooks,
    });
    if (options.uiStore) {
      attachUiSurface(mcp, options.uiStore, options.airtable, getPrincipal, hub);
    }
  }

  // =========================================================================
  // Resources & Resource Templates (backed by 2026-07-28 subscriptions/listen)
  // =========================================================================

  mcp.registerResource(
    'sqlite-tables',
    'sqlite://tables',
    {
      title: 'SQLite Tables Catalog',
      description: 'List of all user tables and schemas in the SQLite database.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      const visible = store
        .listTables()
        .filter((t) => canReadPhysicalTable(p, t.name));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ tables: visible }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'sqlite-events-feed',
    'sqlite://events/feed',
    {
      title: 'SQLite Global Event Feed',
      description: 'Most recent CRUD change events across all watched SQLite tables.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      assertPermission(p, 'events');
      const visibleEvents = store
        .getRecentEvents(50)
        .filter((e) => canReadPhysicalTable(p,e.table)&&canPerform(p,'events',{physicalTable:e.table}));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                latestSeq: hasUnrestrictedTableScope(p,['read','events'])?store.getLatestSeq():undefined,
                cursor: store.encodeEventCursor(store.getLatestSeq(),{principal:p}),
                events: visibleEvents.map(event=>store.presentEventRecord(event,{principal:p})),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'sqlite-subscriptions',
    'sqlite://events/subscriptions',
    {
      title: 'Active Event Subscriptions',
      description: 'All active filtered event subscriptions.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      assertPermission(p, 'events');
      const visibleSubs = store
        .listSubscriptions()
        .filter((s) => s.table === '*' ? hasUnrestrictedTableScope(p,['read','events']) : canReadPhysicalTable(p,s.table)&&canPerform(p,'events',{physicalTable:s.table}));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                subscriptions: visibleSubs.map((s) => ({
                  ...store.presentSubscription(s,p),
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'sqlite-table',
    new ResourceTemplate('sqlite://tables/{table}', {
      list: async () => {
        const p = getPrincipal();
        return {
          resources: store
            .listTables()
            .filter((t) => canReadPhysicalTable(p, t.name))
            .map((t) => ({
              uri: `sqlite://tables/${t.name}`,
              name: `Table: ${t.name}`,
              description: `Schema and rows for SQLite table "${t.name}" (${t.rowCount} rows)`,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'SQLite Table Snapshot',
      description: 'Schema metadata and latest rows for a specific SQLite table.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const table = String(variables.table);
      assertPermission(getPrincipal(), 'read', { physicalTable: table });
      const schema = store.describeTable(table);
      const data = store.readRecords(table, { limit: 100, offset: 0 });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ schema, ...data }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'sqlite-table-row',
    new ResourceTemplate('sqlite://tables/{table}/rows/{id}', {
      list: undefined,
    }),
    {
      title: 'SQLite Table Row',
      description: 'Single SQLite row by primary key or rowid.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const table = String(variables.table);
      assertPermission(getPrincipal(), 'read', { physicalTable: table });
      const id = decodeURIComponent(String(variables.id));
      const row = store.getRecord(table, id);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ table, id, found: row !== null, row }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'sqlite-event-subscription',
    new ResourceTemplate('sqlite://events/subscriptions/{subscriptionId}', {
      list: async () => {
        const p = getPrincipal();
        if (!canPerform(p, 'events')) return { resources: [] };
        return {
          resources: store
            .listSubscriptions()
            .filter((sub) => sub.table === '*' ? hasUnrestrictedTableScope(p,['read','events']) : canReadPhysicalTable(p,sub.table)&&canPerform(p,'events',{physicalTable:sub.table}))
            .map((sub) => ({
              uri: sub.resourceUri,
              name: sub.name ?? `Subscription ${sub.id}`,
              description: `Filtered events on "${sub.table}" (${sub.operations.join(', ')})`,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'Filtered SQLite Event Subscription Feed',
      description:
        'Subscribe to this URI via subscriptions/listen to receive real-time notifications when matching rows change, and read this URI to fetch matching events.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const p = getPrincipal();
      const subscriptionId = String(variables.subscriptionId);
      const sub = store.getSubscription(subscriptionId);
      if (!sub) {
        throw new Error(`Subscription "${subscriptionId}" not found.`);
      }
      if (sub.table !== '*') {
        assertPermission(p, 'events', { physicalTable: sub.table });
        assertPermission(p, 'read', { physicalTable: sub.table });
      } else {
        assertPermission(p, 'events');
      }
      const polled = store.pollEvents({
        principal:p,
        subscriptionId,
        limit: 100,
        ack: false,
      });
      const visibleEvents = polled.events.filter((ev) => canReadPhysicalTable(p, ev.table) && canPerform(p, 'events', {physicalTable:ev.table}));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                subscription: {
                  ...store.presentSubscription(sub,p),
                },
                events: visibleEvents.map(event=>store.presentEventRecord(event,{principal:p,subscriptionId})),
                cursor: polled.cursor,
                hasMore: polled.hasMore,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // =========================================================================
  // Schema Tools
  // =========================================================================

  mcp.registerTool(
    'sqlite_create_table',
    {
      title: 'Create SQLite Table',
      description: 'Creates a new SQLite table with typed columns and constraints.',
      inputSchema: z.object({
        table: z.string().min(1),
        columns: z.array(ColumnDefinitionSchema).min(1),
        ifNotExists: z.boolean().optional().default(true),
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ table, columns, ifNotExists }) => {
      assertPermission(getPrincipal(), 'schema', { physicalTable: table });
      const created = store.createTable(table, columns, ifNotExists);
      return jsonResult({
        table: created as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'sqlite_list_tables',
    {
      title: 'List SQLite Tables',
      description: 'Lists all user tables with column schemas and row counts.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async () => {
      const p = getPrincipal();
      const tables = store
        .listTables()
        .filter((t) => canReadPhysicalTable(p, t.name));
      return jsonResult({
        tables: tables as unknown as Array<Record<string, unknown>>,
      });
    },
  );

  mcp.registerTool(
    'sqlite_describe_table',
    {
      title: 'Describe SQLite Table',
      description: 'Returns column definitions, primary key, and row count for a table.',
      inputSchema: z.object({
        table: z.string().min(1),
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ table }) => {
      assertPermission(getPrincipal(), 'read', { physicalTable: table });
      const info = store.describeTable(table);
      return jsonResult({
        table: info as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'sqlite_drop_table',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Drop SQLite Table',
      description: 'Drops a user SQLite table.',
      inputSchema: z.object({
        table: z.string().min(1),
        ifExists: z.boolean().optional().default(true),
      }),
      outputSchema: z.object({
        dropped: z.boolean(),
        table: z.string(),
      }),
    },
    async ({ table, ifExists }) => {
      assertPermission(getPrincipal(), 'schema', { physicalTable: table });
      if (options?.airtable) {
        const match = options.airtable.findTableByPhysicalName(table);
        if (match) {
          assertPermission(getPrincipal(), 'schema', {
            baseId: match.baseId,
            table: match.tableSlug,
          });
          const deleted = options.airtable.deleteTable(match.baseId, match.tableSlug);
          return jsonResult({ dropped: deleted.deleted, table });
        }
      }
      return jsonResult(store.dropTable(table, ifExists));
    },
  );

  // =========================================================================
  // CRUD Tools
  // =========================================================================

  mcp.registerTool(
    'sqlite_create_record',
    {
      title: 'Create SQLite Record',
      description:
        'Inserts a new record into a table and emits a matching create event to subscribers.',
      inputSchema: z.object({
        table: z.string().min(1),
        data: z.record(z.string(), z.unknown()),
      }),
      outputSchema: z.object({
        row: z.record(z.string(), z.unknown()),
        eventId: z.string(),
        seq: z.number().optional(),
        cursor:z.string(),
      }),
    },
    async ({ table, data }) => {
      assertPermission(getPrincipal(), 'create', { physicalTable: table });
      const res = store.createRecord(table, data);
      return jsonResult({
        row: res.row,
        eventId: res.event.eventId,
        seq: hasUnrestrictedTableScope(getPrincipal(),['read','events'])?res.event.seq:undefined,
        cursor:store.encodeEventCursor(res.event.seq,{principal:getPrincipal(),table}),
      });
    },
  );

  mcp.registerTool(
    'sqlite_read_records',
    {
      title: 'Read SQLite Records',
      description:
        'Queries records from a table using structured filters, column projection, sorting, and pagination.',
      inputSchema: z.object({
        table: z.string().min(1),
        filters: z.array(FilterConditionSchema).optional(),
        columns: z.array(z.string().min(1)).optional(),
        orderBy: z.array(OrderBySchema).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      outputSchema: z.object({
        rows: z.array(z.record(z.string(), z.unknown())),
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
      }),
    },
    async ({ table, filters, columns, orderBy, limit, offset }) => {
      assertPermission(getPrincipal(), 'read', { physicalTable: table });
      return jsonResult(
        store.readRecords(table, { filters, columns, orderBy, limit, offset }),
      );
    },
  );

  mcp.registerTool(
    'sqlite_get_record',
    {
      title: 'Get SQLite Record',
      description: 'Fetches a single record by primary key (or specified idColumn).',
      inputSchema: z.object({
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]),
        idColumn: z.string().min(1).optional(),
      }),
      outputSchema: z.object({
        found: z.boolean(),
        row: z.record(z.string(), z.unknown()).nullable(),
      }),
    },
    async ({ table, id, idColumn }) => {
      assertPermission(getPrincipal(), 'read', { physicalTable: table });
      const row = store.getRecord(table, id, idColumn);
      return jsonResult({
        found: row !== null,
        row,
      });
    },
  );

  mcp.registerTool(
    'sqlite_update_records',
    {
      title: 'Update SQLite Records',
      description:
        'Updates record(s) matching id and/or filters, computes changedFields, and emits update events.',
      inputSchema: z.object({
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]).optional(),
        idColumn: z.string().min(1).optional(),
        filters: z.array(FilterConditionSchema).optional(),
        data: z.record(z.string(), z.unknown()),
        allowUpdateAll: z.boolean().optional(),
      }),
      outputSchema: z.object({
        updatedCount: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
        eventIds: z.array(z.string()),
      }),
    },
    async ({ table, id, idColumn, filters, data, allowUpdateAll }) => {
      assertPermission(getPrincipal(), 'update', { physicalTable: table });
      const res = store.updateRecords(table, {
        id,
        idColumn,
        filters,
        data,
        allowUpdateAll,
      });
      return jsonResult({
        updatedCount: res.updatedCount,
        rows: res.rows,
        eventIds: res.events.map((e) => e.eventId),
      });
    },
  );

  mcp.registerTool(
    'sqlite_delete_records',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Delete SQLite Records',
      description:
        'Deletes record(s) matching id and/or filters and emits delete events with before snapshots.',
      inputSchema: z.object({
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]).optional(),
        idColumn: z.string().min(1).optional(),
        filters: z.array(FilterConditionSchema).optional(),
        allowDeleteAll: z.boolean().optional(),
      }),
      outputSchema: z.object({
        deletedCount: z.number(),
        deletedRows: z.array(z.record(z.string(), z.unknown())),
        eventIds: z.array(z.string()),
      }),
    },
    async ({ table, id, idColumn, filters, allowDeleteAll }) => {
      assertPermission(getPrincipal(), 'delete', { physicalTable: table });
      const res = store.deleteRecords(table, {
        id,
        idColumn,
        filters,
        allowDeleteAll,
      });
      return jsonResult({
        deletedCount: res.deletedCount,
        deletedRows: res.deletedRows,
        eventIds: res.events.map((e) => e.eventId),
      });
    },
  );

  mcp.registerTool(
    'sqlite_query_readonly',
    {
      title: 'Run Read-Only SQLite Query',
      description:
        'Executes a validated read-only SELECT/WITH/EXPLAIN query with optional positional parameters.',
      inputSchema: z.object({
        sql: z.string().min(1),
        params: z.array(z.unknown()).optional(),
      }),
      outputSchema: z.object({
        rows: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number(),
      }),
    },
    async ({ sql, params }) => {
      const p = getPrincipal();
      if (!p.permissions.allowRawSql || !canPerform(p, 'sql')) {
        throw new Error(
          `Permiso denegado: el usuario "${p.name}" no tiene permiso para ejecutar SQL directo.`,
        );
      }
      const isGlobal =
        p.isRootAdmin ||
        (p.permissions.allowedBases.includes('*') &&
          p.permissions.allowedTables.includes('*') &&
          p.permissions.tableRules.length === 0);
      if (isGlobal) {
        return jsonResult(store.queryReadOnly(sql, params));
      }
      if (isPragmaTableListQuery(sql)) {
        const res = store.queryReadOnly(sql, params);
        const filteredRows = res.rows.filter(
          (r) => typeof r.name === 'string' && canReadPhysicalTable(p, r.name),
        );
        return jsonResult({ rows: filteredRows, rowCount: filteredRows.length });
      }
      const referenced = extractSqlReferencedTables(sql);
      if (referenced.length === 0) {
        throw new Error(
          'Permiso denegado: debes referenciar explícitamente las tablas autorizadas en tu consulta SQL.',
        );
      }
      for (const tbl of referenced) {
        assertPermission(p, 'read', { physicalTable: tbl });
        assertPermission(p, 'sql', { physicalTable: tbl });
      }
      return jsonResult(store.queryReadOnly(sql, params));
    },
  );

  // =========================================================================
  // Subscription & Event Tools
  // =========================================================================

  mcp.registerTool(
    'events_subscribe',
    {
      title: 'Subscribe to Filtered SQLite Events',
      description:
        'Creates a filtered subscription for create/update/delete events. Returns a resourceUri you can watch via MCP subscriptions/listen, plus optional webhook delivery.',
      inputSchema: z.object({
        name: z.string().optional(),
        table: z.string().min(1).default('*'),
        operations: z
          .array(CrudOperationSchema)
          .min(1)
          .default(['create', 'update', 'delete']),
        filters: z.array(FilterConditionSchema).optional(),
        changedFields: z.array(z.string().min(1)).optional(),
        matchTarget: MatchTargetSchema.optional(),
        webhookUrl: z.url().optional(),
        webhookSecret: z.string().min(1).optional(),
        ttlMs: z.number().int().positive().optional(),
      }),
      outputSchema: z.object({
        subscription: z.record(z.string(), z.unknown()),
        cursor: z.string(),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      if(input.webhookUrl&&!hub.supportsManagedWebhooks)throw new Error('Los webhooks requieren el runtime Node.');
      if (isVaultReference(input.webhookSecret)) throw new Error('Las referencias vault y los webhooks administrados requieren sus herramientas dedicadas.');
      if (input.table !== '*') {
        assertPermission(p, 'events', { physicalTable: input.table });
        assertPermission(p, 'read', { physicalTable: input.table });
      } else {
        assertPermission(p, 'events');
        if (!hasUnrestrictedTableScope(p, ['events', 'read'])) {
          throw new Error(
            'Permiso denegado: solo un usuario con alcance global sobre todas las bases/tablas puede suscribirse con table="*". Especifica una tabla concreta.',
          );
        }
      }
      const validatedWebhookUrl = input.webhookUrl
        ? validateWebhookUrl(input.webhookUrl, {
            allowPrivate: hub.allowPrivateWebhooks,
          }).toString()
        : undefined;
      const sub = store.createSubscription({
        ownerId: p.id,
        authorizationId:p.authorizationId,
        name: input.name,
        table: input.table,
        operations: input.operations,
        filters: input.filters,
        changedFields: input.changedFields,
        matchTarget: input.matchTarget,
        webhookUrl: validatedWebhookUrl,
        webhookSecret: input.webhookSecret,
        ttlMs: input.ttlMs,
      });
      hub.notifyResourcesListChanged();
      return jsonResult({
        subscription: {
          ...store.presentSubscription(sub,getPrincipal()),
        },
        cursor: store.encodeEventCursor(sub.lastSeq,{principal:getPrincipal(),subscriptionId:sub.id}),
      });
    },
  );

  mcp.registerTool(
    'events_unsubscribe',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Unsubscribe from SQLite Events',
      description: 'Removes an active event subscription by ID.',
      inputSchema: z.object({
        id: z.string().min(1),
      }),
      outputSchema: z.object({
        unsubscribed: z.boolean(),
        id: z.string(),
      }),
    },
    async ({ id }) => {
      const p = getPrincipal();
      const sub = store.getSubscription(id);
      if(sub?.ownerId && sub.ownerId!==p.id&&!p.isRootAdmin)throw new Error('La suscripción pertenece a otra identidad.');
      if (sub && sub.table !== '*') {
        assertPermission(p, 'events', { physicalTable: sub.table });
      } else {
        assertPermission(p, 'events');
      }
      const unsubscribed = store.deleteSubscription(id);
      if (unsubscribed) {
        hub.notifyResourcesListChanged();
      }
      return jsonResult({ unsubscribed, id });
    },
  );

  mcp.registerTool('events_renew',{title:'Renovar suscripción de recurso',description:'Renueva el lease de una suscripción de recurso propia. No consulta datos; los cambios llegan por push.',inputSchema:z.object({id:z.string().min(1),ttlMs:z.number().int().min(60000).max(86400000).default(3600000)})},async({id,ttlMs})=>{
    const p=getPrincipal(),sub=store.getSubscription(id);
    if(!sub||sub.ownerId!==p.id||sub.webhookUrl)throw new Error('La suscripción de recurso no pertenece a esta identidad.');
    if(!store.isSubscriptionAuthorized(sub))throw new Error('La autorización de la suscripción fue revocada; crea una nueva.');
    return jsonResult({subscription:store.presentSubscription(store.renewSubscription(id,ttlMs)!,p)});
  });

  mcp.registerTool(
    'events_list_subscriptions',
    {
      title: 'List Event Subscriptions',
      description: 'Lists active (or all) event subscriptions with their filters and resource URIs.',
      inputSchema: z.object({
        includeExpired: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        subscriptions: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ includeExpired }) => {
      const p = getPrincipal();
      assertPermission(p, 'events');
      const subscriptions = store
        .listSubscriptions(includeExpired)
        .filter((s) => s.table === '*' ? hasUnrestrictedTableScope(p,['read','events']) : canReadPhysicalTable(p,s.table)&&canPerform(p,'events',{physicalTable:s.table}))
        .map((s) => ({
          ...store.presentSubscription(s,p),
        }));
      return jsonResult({ subscriptions });
    },
  );

  mcp.registerTool(
    'events_poll',
    {
      title: 'Poll Filtered SQLite Events',
      description:
        'Polls persisted change events matching a subscriptionId or ad-hoc table/operation/column filters from a cursor.',
      inputSchema: z.object({
        subscriptionId: z.string().min(1).optional(),
        table: z.string().min(1).optional(),
        operations: z.array(CrudOperationSchema).optional(),
        filters: z.array(FilterConditionSchema).optional(),
        changedFields: z.array(z.string().min(1)).optional(),
        matchTarget: MatchTargetSchema.optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        ack: z.boolean().optional().default(true),
      }),
      outputSchema: z.object({
        events: z.array(z.record(z.string(), z.unknown())),
        occurrences: z.array(z.record(z.string(), z.unknown())),
        cursor: z.string(),
        hasMore: z.boolean(),
        truncated: z.boolean(),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      if (input.subscriptionId) {
        const sub = store.getSubscription(input.subscriptionId);
        if (sub && sub.table !== '*') {
          assertPermission(p, 'events', { physicalTable: sub.table });
          assertPermission(p, 'read', { physicalTable: sub.table });
        } else {
          assertPermission(p, 'events');
        }
      } else if (input.table && input.table !== '*') {
        assertPermission(p, 'events', { physicalTable: input.table });
        assertPermission(p, 'read', { physicalTable: input.table });
      } else {
        assertPermission(p, 'events');
      }
      const polled = store.pollEvents({...input,principal:p});
      const visibleEvents = polled.events.filter((ev) => canReadPhysicalTable(p, ev.table) && canPerform(p, 'events', {physicalTable:ev.table}));
      const visibleOccs = polled.occurrences.filter((occ) =>
        canReadPhysicalTable(p, occ.data.table) && canPerform(p, 'events', {physicalTable:occ.data.table}),
      );
      const safeCursor = polled.cursor;
      return jsonResult({
        events: visibleEvents.map(event=>store.presentEventRecord(event,{...input,principal:p})),
        occurrences: visibleOccs.map(event=>store.presentEventOccurrence(event,{...input,principal:p})),
        cursor: safeCursor,
        hasMore: polled.hasMore,
        truncated: polled.truncated,
      });
    },
  );

  if (options?.trackLiveServer) {
    const detach = hub.attachLiveServer(mcp, (uri) =>
      usedLegacySubscribe ? legacySubscriptions.has(uri) : true,
    );
    const prevOnClose = mcp.server.onclose;
    mcp.server.onclose = () => {
      detach();
      prevOnClose?.();
    };
  }

  return mcp;
}
