import { attachRelationsTools } from './relationsTools.js';
import { publicAutomationValue, publicAutomationJson } from '../airtable/publicAutomation.js';
import * as z from 'zod/v4';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { FilterConditionSchema, OrderBySchema } from '../types.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import {
  AirtableFieldInputSchema,
  AutomationActionSchema,
  AutomationTriggerSchema,
  FieldOptionsSchema,
} from '../airtable/types.js';
import {
  BaseTemplateIdSchema,
  applyBaseTemplate,
  listBaseTemplates,
} from '../airtable/templates.js';
import {
  assertImportBasePermissions,
  BaseSnapshotImportModeSchema,
  exportBaseSnapshot,
  importBaseSnapshot,
  MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE,
  parseBaseSnapshot,
} from '../airtable/baseSnapshot.js';
import {
  assertPermission,
  canPerform,
  hasUnrestrictedTableScope,
  ROOT_ADMIN_PRINCIPAL,
  type AuthPrincipal,
} from '../auth/authTypes.js';
import type { UiStore } from '../ui/uiStore.js';

function jsonResult<T extends Record<string, unknown>>(output: T) {
  output=publicAutomationValue(output);
  return {
    content: [
      {
        type: 'text' as const,
        text: publicAutomationJson(output, null, 2),
      },
    ],
    structuredContent: output,
  };
}

function assertExpandLinksPermission(
  airtable: AirtableEngine,
  principal: AuthPrincipal,
  baseId: string,
  table: string,
  expandLinks?: boolean,
): void {
  for (const target of airtable.getLinkTargets(baseId, table, Boolean(expandLinks))) {
    assertPermission(principal, 'read', target);
  }
}

export interface AttachAirtableSurfaceOptions {
  uiStore?: UiStore;
  allowPrivateWebhooks?: boolean;
}

export function attachAirtableSurface(
  mcp: McpServer,
  airtable: AirtableEngine,
  getPrincipal: () => AuthPrincipal = () => ROOT_ADMIN_PRINCIPAL,
  surfaceOptions?: AttachAirtableSurfaceOptions,
): void {
  attachRelationsTools(mcp,airtable,getPrincipal);
  // =========================================================================
  // Recursos Airtable Headless (observables vía subscriptions/listen)
  // =========================================================================

  mcp.registerResource(
    'airtable-bases',
    'sqlite://bases',
    {
      title: 'Bases Lógicas (Airtable Headless)',
      description: 'Catálogo de todas las bases lógicas en la instancia SQLite.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      const visibleBases = airtable
        .listBases()
        .filter((b) => canPerform(p, 'read', { baseId: b.id }));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson({ bases: visibleBases }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'airtable-base-schema',
    new ResourceTemplate('sqlite://bases/{baseId}', {
      list: async () => {
        const p = getPrincipal();
        return {
          resources: airtable
            .listBases()
            .filter((b) => canPerform(p, 'read', { baseId: b.id }))
            .map((b) => ({
              uri: `sqlite://bases/${b.id}`,
              name: `Base: ${b.name}`,
              description: b.description ?? `Esquema de la base "${b.id}"`,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'Esquema de Base',
      description: 'Tablas, campos ricos, vistas y automatizaciones de una Base.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const p = getPrincipal();
      const baseId = String(variables.baseId);
      assertPermission(p, 'read', { baseId });
      const schema = airtable.getBaseSchema(baseId);
      const visibleTables = schema.tables.filter((t) =>
        canPerform(p, 'read', { baseId, table: t.slug }),
      );
      const visibleViews = schema.views.filter((v) =>
        canPerform(p, 'read', { baseId, table: v.tableSlug }),
      );
      const visibleAutomations = canPerform(p, 'automations', { baseId })
        ? schema.automations
        : [];
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson(
              {
                base: schema.base,
                tables: visibleTables,
                views: visibleViews,
                automations: visibleAutomations,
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
    'airtable-views',
    'sqlite://views',
    {
      title: 'Vistas Guardadas',
      description: 'Listado de todas las vistas guardadas (grid, kanban, list).',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      const visibleViews = airtable
        .listViews()
        .filter((v) => canPerform(p, 'read', { baseId: v.baseId, table: v.tableSlug }));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson({ views: visibleViews }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'airtable-view-data',
    new ResourceTemplate('sqlite://views/{viewId}', {
      list: async () => {
        const p = getPrincipal();
        return {
          resources: airtable
            .listViews()
            .filter((v) => canPerform(p, 'read', { baseId: v.baseId, table: v.tableSlug }))
            .map((v) => ({
              uri: v.resourceUri,
              name: `Vista: ${v.name} (${v.tableSlug})`,
              description: `Vista ${v.type} en ${v.baseId}/${v.tableSlug}`,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'Datos de Vista Guardada',
      description:
        'Registros hidratados y agrupados según filtros/orden de la vista. Suscribible vía subscriptions/listen.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const p = getPrincipal();
      const viewId = String(variables.viewId);
      const view = airtable.getView(viewId);
      if (view) {
        assertPermission(p, 'read', { baseId: view.baseId, table: view.tableSlug });
        assertExpandLinksPermission(airtable, p, view.baseId, view.tableSlug, true);
      } else {
        assertPermission(p, 'read');
      }
      const result = airtable.queryView(viewId, { limit: 200, expandLinks: true });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson(result, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'airtable-automations',
    'sqlite://automations',
    {
      title: 'Automatizaciones Reactivas',
      description: 'Listado de automatizaciones configuradas en todas las bases.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const p = getPrincipal();
      const visible = airtable.automations
        .listAutomations()
        .filter((a) => canPerform(p, 'automations', { baseId: a.baseId }));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson({ automations: visible }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'airtable-automation-runs',
    new ResourceTemplate('sqlite://automations/{automationId}/runs', {
      list: async () => {
        const p = getPrincipal();
        return {
          resources: airtable.automations
            .listAutomations()
            .filter((a) => canPerform(p, 'automations', { baseId: a.baseId }))
            .map((a) => ({
              uri: a.resourceUri,
              name: `Ejecuciones: ${a.name}`,
              description: `Historial de ejecuciones de la automatización ${a.id}`,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'Bitácora de Ejecuciones de Automatización',
      description: 'Historial de disparos reactivos (success, error, skipped_depth).',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const p = getPrincipal();
      const automationId = String(variables.automationId);
      const automation = airtable.automations.getAutomation(automationId);
      if (!automation) {
        assertPermission(p, 'automations');
        throw new Error(`La automatización "${automationId}" no existe.`);
      }
      assertPermission(p, 'automations', { baseId: automation.baseId });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson(
              {
                automation,
                runs: airtable.automations.listRuns(automationId, 100),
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
    'airtable-record-comments',
    new ResourceTemplate(
      'sqlite://bases/{baseId}/tables/{table}/rows/{rowId}/comments',
      { list: undefined },
    ),
    {
      title: 'Comentarios de Registro',
      description: 'Hilo de comentarios asociado a un registro.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const baseId = String(variables.baseId);
      const table = String(variables.table);
      assertPermission(getPrincipal(), 'read', { baseId, table });
      const rowId = decodeURIComponent(String(variables.rowId));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: publicAutomationJson(
              {
                baseId,
                table,
                rowId,
                comments: airtable.listComments(baseId, table, rowId),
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
  // Herramientas de Bases y Esquema Rico (at_*)
  // =========================================================================

  mcp.registerTool(
    'at_create_base',
    {
      title: 'Crear Base Lógica',
      description: 'Crea una nueva Base lógica aislada dentro de SQLite (ej. crm, proyectos).',
      inputSchema: z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        description: z.string().optional(),
      }),
      outputSchema: z.object({
        base: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ id, name, description }) => {
      assertPermission(getPrincipal(), 'schema', { baseId: id });
      return jsonResult({
        base: airtable.createBase(id, name, description) as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_list_bases',
    {
      title: 'Listar Bases',
      description: 'Lista todas las Bases lógicas disponibles.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        bases: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async () => {
      const p = getPrincipal();
      const bases = airtable
        .listBases()
        .filter((b) => canPerform(p, 'read', { baseId: b.id }));
      return jsonResult({
        bases: bases as unknown as Array<Record<string, unknown>>,
      });
    },
  );

  mcp.registerTool(
    'at_get_base_schema',
    {
      title: 'Obtener Esquema de Base',
      description: 'Devuelve tablas, campos ricos, vistas y automatizaciones de una Base.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
      }),
      outputSchema: z.object({
        base: z.record(z.string(), z.unknown()),
        tables: z.array(z.record(z.string(), z.unknown())),
        views: z.array(z.record(z.string(), z.unknown())),
        automations: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId }) => {
      const p = getPrincipal();
      assertPermission(p, 'read', { baseId });
      const schema = airtable.getBaseSchema(baseId);
      const visibleTables = schema.tables.filter((t) =>
        canPerform(p, 'read', { baseId, table: t.slug }),
      );
      const visibleViews = schema.views.filter((v) =>
        canPerform(p, 'read', { baseId, table: v.tableSlug }),
      );
      const visibleAutomations = canPerform(p, 'automations', { baseId })
        ? schema.automations
        : [];
      return jsonResult({
        base: schema.base as unknown as Record<string, unknown>,
        tables: visibleTables as unknown as Array<Record<string, unknown>>,
        views: visibleViews as unknown as Array<Record<string, unknown>>,
        automations: visibleAutomations as unknown as Array<Record<string, unknown>>,
      });
    },
  );

  mcp.registerTool(
    'at_delete_base',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Base Lógica',
      description: 'Elimina una Base lógica (excepto "default") junto con sus tablas y metadatos.',
      inputSchema: z.object({
        id: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
      }),
    },
    async ({ id }) => {
      assertPermission(getPrincipal(), 'schema', { baseId: id });
      return jsonResult(airtable.deleteBase(id));
    },
  );

  mcp.registerTool(
    'at_create_table',
    {
      title: 'Crear Tabla Rica (Airtable)',
      description:
        'Crea una tabla con campos tipados (text, number, currency, checkbox, single_select, multi_select, link, lookup, rollup, formula, etc.).',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        slug: z.string().min(1),
        name: z.string().optional(),
        description: z.string().optional(),
        primaryField: z.string().min(1).optional(),
        fields: z.array(AirtableFieldInputSchema).min(1),
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async (input) => {
      assertPermission(getPrincipal(), 'schema', { baseId: input.baseId, table: input.slug });
      return jsonResult({
        table: airtable.createTable(input) as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_add_field',
    {
      title: 'Agregar Campo a Tabla',
      description: 'Añade un campo físico o calculado (link, lookup, rollup, formula) a una tabla existente.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        field: AirtableFieldInputSchema,
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, field }) => {
      assertPermission(getPrincipal(), 'schema', { baseId, table });
      return jsonResult({
        table: airtable.addField(baseId, table, field) as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_update_field',
    {
      title: 'Actualizar Campo de Tabla',
      description: 'Renombra o actualiza opciones (choices, fórmula, required, unique) de un campo.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        fieldName: z.string().min(1),
        newName: z.string().min(1).optional(),
        required: z.boolean().optional(),
        unique: z.boolean().optional(),
        defaultValue: z.unknown().optional(),
        description: z.string().optional(),
        options: FieldOptionsSchema.optional(),
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, fieldName, ...updates }) => {
      assertPermission(getPrincipal(), 'schema', { baseId, table });
      return jsonResult({
        table: airtable.updateField(baseId, table, fieldName, updates) as unknown as Record<
          string,
          unknown
        >,
      });
    },
  );

  mcp.registerTool(
    'at_delete_field',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Campo de Tabla',
      description: 'Elimina un campo físico o virtual de una tabla.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        fieldName: z.string().min(1),
      }),
      outputSchema: z.object({
        table: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, fieldName }) => {
      assertPermission(getPrincipal(), 'schema', { baseId, table });
      return jsonResult({
        table: airtable.deleteField(baseId, table, fieldName) as unknown as Record<
          string,
          unknown
        >,
      });
    },
  );

  mcp.registerTool(
    'at_delete_table',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Tabla Rica (Airtable)',
      description:
        'Elimina una tabla Airtable y sus metadatos en cascada (campos, vistas, comentarios y páginas UI asociadas).',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        baseId: z.string(),
        tableSlug: z.string(),
      }),
    },
    async ({ baseId, table }) => {
      assertPermission(getPrincipal(), 'schema', { baseId, table });
      return jsonResult(airtable.deleteTable(baseId, table));
    },
  );

  // =========================================================================
  // Herramientas de Registros Ricos, Lote, Búsqueda, CSV/JSON y Comentarios
  // =========================================================================

  mcp.registerTool(
    'at_create_record',
    {
      title: 'Crear Registro Rico',
      description:
        'Valida tipos/relaciones, inserta el registro, calcula campos virtuales y dispara vistas/automatizaciones.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        data: z.record(z.string(), z.unknown()),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        row: z.record(z.string(), z.unknown()),
        eventId: z.string(),
      }),
    },
    async ({ baseId, table, data, expandLinks }) => {
      const p = getPrincipal();
      assertPermission(p, 'create', { baseId, table });
      assertExpandLinksPermission(airtable, p, baseId, table, expandLinks);
      const res = airtable.createRecord(baseId, table, data, { expandLinks });
      return jsonResult({ row: res.row, eventId: res.event.eventId });
    },
  );

  mcp.registerTool(
    'at_read_records',
    {
      title: 'Consultar Registros Ricos',
      description:
        'Consulta registros con filtros (incluidos campos fórmula/lookup/rollup), ordenamiento, hidratación y expansión de enlaces.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        filters: z.array(FilterConditionSchema).optional(),
        sorts: z.array(OrderBySchema).optional(),
        visibleFields: z.array(z.string().min(1)).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        rows: z.array(z.record(z.string(), z.unknown())),
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
      }),
    },
    async ({ baseId, table, ...opts }) => {
      const p = getPrincipal();
      assertPermission(p, 'read', { baseId, table });
      assertExpandLinksPermission(airtable, p, baseId, table, opts.expandLinks);
      return jsonResult(airtable.readRecords(baseId, table, opts));
    },
  );

  mcp.registerTool(
    'at_get_record',
    {
      title: 'Obtener Registro Rico',
      description: 'Obtiene un registro por ID con campos calculados y enlaces expandidos opcionales.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        found: z.boolean(),
        row: z.record(z.string(), z.unknown()).nullable(),
      }),
    },
    async ({ baseId, table, id, expandLinks }) => {
      const p = getPrincipal();
      assertPermission(p, 'read', { baseId, table });
      assertExpandLinksPermission(airtable, p, baseId, table, expandLinks);
      const row = airtable.getRecord(baseId, table, id, { expandLinks });
      return jsonResult({ found: row !== null, row });
    },
  );

  mcp.registerTool(
    'at_update_record',
    {
      title: 'Actualizar Registro Rico',
      description: 'Valida campos modificados, actualiza el registro y dispara vistas/automatizaciones.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]),
        data: z.record(z.string(), z.unknown()),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        row: z.record(z.string(), z.unknown()),
        eventId: z.string(),
      }),
    },
    async ({ baseId, table, id, data, expandLinks }) => {
      const p = getPrincipal();
      assertPermission(p, 'update', { baseId, table });
      assertExpandLinksPermission(airtable, p, baseId, table, expandLinks);
      const res = airtable.updateRecord(baseId, table, id, data, { expandLinks });
      return jsonResult({ row: res.row, eventId: res.event.eventId });
    },
  );

  mcp.registerTool(
    'at_delete_record',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Registro Rico',
      description: 'Elimina un registro por ID y emite eventos correspondientes.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        id: z.union([z.string(), z.number()]),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        row: z.record(z.string(), z.unknown()).nullable(),
      }),
    },
    async ({ baseId, table, id }) => {
      assertPermission(getPrincipal(), 'delete', { baseId, table });
      return jsonResult(airtable.deleteRecord(baseId, table, id));
    },
  );

  mcp.registerTool(
    'at_upsert_record',
    {
      title: 'Upsert de Registro',
      description: 'Busca un registro por matchFields; lo actualiza si existe o lo crea si no existe.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        matchFields: z.array(z.string().min(1)).min(1),
        data: z.record(z.string(), z.unknown()),
      }),
      outputSchema: z.object({
        action: z.enum(['created', 'updated']),
        row: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, matchFields, data }) => {
      const p = getPrincipal();
      assertPermission(p, 'create', { baseId, table });
      assertPermission(p, 'update', { baseId, table });
      return jsonResult(airtable.upsertRecord(baseId, table, matchFields, data));
    },
  );

  mcp.registerTool(
    'at_batch_create_records',
    {
      title: 'Crear Registros en Lote',
      description: 'Crea múltiples registros validando cada uno y emitiendo sus eventos.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        records: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
      }),
      outputSchema: z.object({
        createdCount: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId, table, records }) => {
      assertPermission(getPrincipal(), 'create', { baseId, table });
      const rows = airtable.batchCreateRecords(baseId, table, records);
      return jsonResult({ createdCount: rows.length, rows });
    },
  );

  mcp.registerTool(
    'at_batch_update_records',
    {
      title: 'Actualizar Registros en Lote',
      description: 'Actualiza múltiples registros por ID.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        updates: z
          .array(
            z.object({
              id: z.union([z.string(), z.number()]),
              data: z.record(z.string(), z.unknown()),
            }),
          )
          .min(1)
          .max(200),
      }),
      outputSchema: z.object({
        updatedCount: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId, table, updates }) => {
      assertPermission(getPrincipal(), 'update', { baseId, table });
      const rows = airtable.batchUpdateRecords(baseId, table, updates);
      return jsonResult({ updatedCount: rows.length, rows });
    },
  );

  mcp.registerTool(
    'at_search_records',
    {
      title: 'Buscar Registros en Base o Tabla',
      description: 'Busca texto en todos los campos (incluidos calculados) de una tabla o de toda la base.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        query: z.string().min(1),
        table: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      outputSchema: z.object({
        matches: z.array(
          z.object({
            table: z.string(),
            row: z.record(z.string(), z.unknown()),
          }),
        ),
      }),
    },
    async ({ baseId, query, table, limit }) => {
      const p = getPrincipal();
      if (table) {
        assertPermission(p, 'read', { baseId, table });
      } else {
        assertPermission(p, 'read', { baseId });
      }
      const matches = airtable.searchRecords(baseId, query, {
        tableSlug: table,
        limit,
        filterTable: (t) => canPerform(p, 'read', { baseId, table: t }),
      });
      return jsonResult({ matches });
    },
  );

  mcp.registerTool(
    'at_export_table',
    {
      title: 'Exportar Tabla/Vista a JSON o CSV',
      description: 'Exporta registros hidratados de una tabla o vista en formato json o csv.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        format: z.enum(['json', 'csv']).default('json'),
        viewId: z.string().min(1).optional(),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        format: z.enum(['json', 'csv']),
        content: z.string(),
        rowCount: z.number(),
        truncated: z.boolean(),
      }),
    },
    async ({ baseId, table, format, viewId, expandLinks }) => {
      const p = getPrincipal();
      if (viewId) {
        const view = airtable.getView(viewId);
        if (!view) {
          throw new Error(`La vista "${viewId}" no existe.`);
        }
        if (view.baseId !== baseId || view.tableSlug !== table) {
          throw new Error(
            `La vista "${viewId}" pertenece a "${view.baseId}.${view.tableSlug}" y no a "${baseId}.${table}".`,
          );
        }
        assertPermission(p, 'read', { baseId: view.baseId, table: view.tableSlug });
        assertExpandLinksPermission(airtable, p, view.baseId, view.tableSlug, expandLinks);
      }
      assertPermission(p, 'read', { baseId, table });
      assertExpandLinksPermission(airtable, p, baseId, table, expandLinks);
      return jsonResult(airtable.exportTable(baseId, table, format, { viewId, expandLinks }));
    },
  );

  mcp.registerTool(
    'at_import_records',
    {
      title: 'Importar Registros desde JSON o CSV',
      description: 'Importa registros validando esquema, con soporte opcional de upsert.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        format: z.enum(['json', 'csv']),
        content: z.string().min(1),
        upsertMatchFields: z.array(z.string().min(1)).optional(),
        ignoreUnknownFields: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        created: z.number(),
        updated: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId, table, format, content, upsertMatchFields, ignoreUnknownFields }) => {
      const p = getPrincipal();
      assertPermission(p, 'create', { baseId, table });
      if (upsertMatchFields && upsertMatchFields.length > 0) {
        assertPermission(p, 'update', { baseId, table });
      }
      return jsonResult(
        airtable.importRecords(baseId, table, format, content, {
          upsertMatchFields,
          ignoreUnknownFields,
        }),
      );
    },
  );

  // =========================================================================
  // Comentarios
  // =========================================================================

  mcp.registerTool(
    'at_add_comment',
    {
      title: 'Agregar Comentario a Registro',
      description: 'Agrega un comentario a un registro específico y notifica a suscriptores.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        rowId: z.union([z.string(), z.number()]),
        author: z.string().min(1).default('agent'),
        body: z.string().min(1),
      }),
      outputSchema: z.object({
        comment: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, rowId, author, body }) => {
      assertPermission(getPrincipal(), 'create', { baseId, table });
      return jsonResult({
        comment: airtable.addComment(baseId, table, rowId, author, body) as unknown as Record<
          string,
          unknown
        >,
      });
    },
  );

  mcp.registerTool(
    'at_list_comments',
    {
      title: 'Listar Comentarios de Registro',
      description: 'Lista los comentarios de un registro ordenados cronológicamente.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        rowId: z.union([z.string(), z.number()]),
      }),
      outputSchema: z.object({
        comments: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId, table, rowId }) => {
      assertPermission(getPrincipal(), 'read', { baseId, table });
      return jsonResult({
        comments: airtable.listComments(baseId, table, rowId) as unknown as Array<
          Record<string, unknown>
        >,
      });
    },
  );

  mcp.registerTool(
    'at_delete_comment',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Comentario',
      description: 'Elimina un comentario por su ID y notifica a los suscriptores.',
      inputSchema: z.object({
        commentId: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        commentId: z.string(),
      }),
    },
    async ({ commentId }) => {
      const p = getPrincipal();
      const comment = airtable.getComment(commentId);
      if (comment) {
        assertPermission(p, 'delete', { baseId: comment.baseId, table: comment.tableSlug });
      } else {
        assertPermission(p, 'delete');
      }
      return jsonResult({
        deleted: airtable.deleteComment(commentId),
        commentId,
      });
    },
  );

  // =========================================================================
  // Vistas Guardadas
  // =========================================================================

  mcp.registerTool(
    'at_create_view',
    {
      title: 'Crear Vista Guardada',
      description:
        'Crea una vista (grid, kanban con groupBy, o list) con filtros y orden persistidos; emite notificaciones en sqlite://views/{viewId}.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        table: z.string().min(1),
        name: z.string().min(1),
        type: z.enum(['grid', 'kanban', 'list']).optional(),
        filters: z.array(FilterConditionSchema).optional(),
        sorts: z.array(OrderBySchema).optional(),
        visibleFields: z.array(z.string().min(1)).optional(),
        groupBy: z.string().min(1).optional(),
      }),
      outputSchema: z.object({
        view: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ baseId, table, name, type, filters, sorts, visibleFields, groupBy }) => {
      assertPermission(getPrincipal(), 'schema', { baseId, table });
      return jsonResult({
        view: airtable.createView({
          baseId,
          tableSlug: table,
          name,
          type,
          filters,
          sorts,
          visibleFields,
          groupBy,
        }) as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_list_views',
    {
      title: 'Listar Vistas',
      description: 'Lista vistas guardadas filtrando opcionalmente por base y tabla.',
      inputSchema: z.object({
        baseId: z.string().min(1).optional(),
        table: z.string().min(1).optional(),
      }),
      outputSchema: z.object({
        views: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId, table }) => {
      const p = getPrincipal();
      if (baseId && table) {
        assertPermission(p, 'read', { baseId, table });
      } else if (baseId) {
        assertPermission(p, 'read', { baseId });
      }
      const views = airtable
        .listViews(baseId, table)
        .filter((v) => canPerform(p, 'read', { baseId: v.baseId, table: v.tableSlug }));
      return jsonResult({
        views: views as unknown as Array<Record<string, unknown>>,
      });
    },
  );

  mcp.registerTool(
    'at_query_view',
    {
      title: 'Consultar Vista Guardada',
      description: 'Ejecuta los filtros/orden/proyección/groupBy de una vista guardada.',
      inputSchema: z.object({
        viewId: z.string().min(1),
        limit: z.number().int().min(1).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        expandLinks: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        view: z.record(z.string(), z.unknown()),
        rows: z.array(z.record(z.string(), z.unknown())),
        total: z.number(),
        groups: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async ({ viewId, limit, offset, expandLinks }) => {
      const p = getPrincipal();
      const view = airtable.getView(viewId);
      if (view) {
        assertPermission(p, 'read', { baseId: view.baseId, table: view.tableSlug });
        assertExpandLinksPermission(airtable, p, view.baseId, view.tableSlug, expandLinks);
      } else {
        assertPermission(p, 'read');
      }
      const res = airtable.queryView(viewId, { limit, offset, expandLinks });
      return jsonResult({
        view: res.view as unknown as Record<string, unknown>,
        rows: res.rows,
        total: res.total,
        ...(res.groups ? { groups: res.groups } : {}),
      });
    },
  );

  mcp.registerTool(
    'at_update_view',
    {
      title: 'Actualizar Vista Guardada',
      description: 'Actualiza filtros, ordenamiento, columnas visibles o groupBy de una vista.',
      inputSchema: z.object({
        viewId: z.string().min(1),
        name: z.string().min(1).optional(),
        type: z.enum(['grid', 'kanban', 'list']).optional(),
        filters: z.array(FilterConditionSchema).optional(),
        sorts: z.array(OrderBySchema).optional(),
        visibleFields: z.array(z.string().min(1)).nullable().optional(),
        groupBy: z.string().min(1).nullable().optional(),
      }),
      outputSchema: z.object({
        view: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ viewId, ...updates }) => {
      const p = getPrincipal();
      const view = airtable.getView(viewId);
      if (view) {
        assertPermission(p, 'schema', { baseId: view.baseId, table: view.tableSlug });
      } else {
        assertPermission(p, 'schema');
      }
      return jsonResult({
        view: airtable.updateView(viewId, updates) as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_delete_view',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Vista',
      description: 'Elimina una vista guardada.',
      inputSchema: z.object({
        viewId: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        viewId: z.string(),
      }),
    },
    async ({ viewId }) => {
      const p = getPrincipal();
      const view = airtable.getView(viewId);
      if (view) {
        assertPermission(p, 'schema', { baseId: view.baseId, table: view.tableSlug });
      } else {
        assertPermission(p, 'schema');
      }
      return jsonResult({ deleted: airtable.deleteView(viewId), viewId });
    },
  );

  // =========================================================================
  // Automatizaciones Reactivas
  // =========================================================================

  mcp.registerTool(
    'at_create_automation',
    {
      title: 'Crear Automatización Reactiva',
      description:
        'Define una regla trigger -> acciones (update_record, create_record, delete_record, add_comment, webhook) con plantillas {{after.campo}} y límite anti-bucles.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        name: z.string().min(1),
        enabled: z.boolean().optional().default(true),
        trigger: AutomationTriggerSchema,
        actions: z.array(AutomationActionSchema).min(1),
        maxDepth: z.number().int().min(1).max(20).optional().default(5),
      }),
      outputSchema: z.object({
        automation: z.record(z.string(), z.unknown()),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      assertPermission(p, 'automations', { baseId: input.baseId });
      if (input.trigger.table === '*') {
        if (!hasUnrestrictedTableScope(p, ['read', 'automations'], input.baseId)) {
          throw new Error(
            'Permiso denegado: trigger.table="*" requiere acceso sin restricciones de tableRules sobre todas las tablas de la base.',
          );
        }
      } else {
        assertPermission(p, 'read', { baseId: input.baseId, table: input.trigger.table });
      }
      for (const act of input.actions) {
        if (act.type === 'webhook') continue;
        const targetBase = act.baseId ?? input.baseId;
        const targetTable = act.table ?? input.trigger.table;
        if (targetBase !== input.baseId) {
          assertPermission(p, 'automations', { baseId: targetBase });
        }
        const neededAction =
          act.type === 'create_record' || act.type === 'add_comment'
            ? 'create'
            : act.type === 'update_record'
              ? 'update'
              : 'delete';
        if (targetTable === '*') {
          if (!hasUnrestrictedTableScope(p, [neededAction], targetBase)) {
            throw new Error(
              `Permiso denegado: acción sobre "*" en "${targetBase}" requiere acceso sin restricciones para "${neededAction}".`,
            );
          }
        } else {
          assertPermission(p, neededAction, { baseId: targetBase, table: targetTable });
        }
      }
      return jsonResult({
        automation: airtable.automations.createAutomation(input) as unknown as Record<
          string,
          unknown
        >,
      });
    },
  );

  mcp.registerTool(
    'at_list_automations',
    {
      title: 'Listar Automatizaciones',
      description: 'Lista todas las automatizaciones configuradas.',
      inputSchema: z.object({
        baseId: z.string().min(1).optional(),
      }),
      outputSchema: z.object({
        automations: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ baseId }) => {
      const p = getPrincipal();
      if (baseId) {
        assertPermission(p, 'automations', { baseId });
      }
      const list = airtable.automations
        .listAutomations(baseId)
        .filter((a) => canPerform(p, 'automations', { baseId: a.baseId }));
      return jsonResult({
        automations: list as unknown as Array<Record<string, unknown>>,
      });
    },
  );

  mcp.registerTool(
    'at_toggle_automation',
    {
      title: 'Activar o Pausar Automatización',
      description: 'Habilita o deshabilita una automatización existente.',
      inputSchema: z.object({
        id: z.string().min(1),
        enabled: z.boolean(),
      }),
      outputSchema: z.object({
        automation: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ id, enabled }) => {
      const p = getPrincipal();
      const auto = airtable.automations.getAutomation(id);
      if (auto) {
        assertPermission(p, 'automations', { baseId: auto.baseId });
      } else {
        assertPermission(p, 'automations');
      }
      return jsonResult({
        automation: airtable.automations.toggleAutomation(id, enabled) as unknown as Record<
          string,
          unknown
        >,
      });
    },
  );

  mcp.registerTool(
    'at_delete_automation',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Automatización',
      description: 'Elimina una automatización.',
      inputSchema: z.object({
        id: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
      }),
    },
    async ({ id }) => {
      const p = getPrincipal();
      const auto = airtable.automations.getAutomation(id);
      if (auto) {
        assertPermission(p, 'automations', { baseId: auto.baseId });
      } else {
        assertPermission(p, 'automations');
      }
      return jsonResult({ deleted: airtable.automations.deleteAutomation(id), id });
    },
  );

  mcp.registerTool(
    'at_list_automation_runs',
    {
      title: 'Listar Ejecuciones de Automatización',
      description: 'Consulta el historial de disparos de una automatización.',
      inputSchema: z.object({
        automationId: z.string().min(1),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      outputSchema: z.object({
        runs: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async ({ automationId, limit }) => {
      const p = getPrincipal();
      const auto = airtable.automations.getAutomation(automationId);
      if (auto) {
        assertPermission(p, 'automations', { baseId: auto.baseId });
      } else {
        assertPermission(p, 'automations');
      }
      return jsonResult({
        runs: airtable.automations.listRuns(automationId, limit) as unknown as Array<
          Record<string, unknown>
        >,
      });
    },
  );

  // =========================================================================
  // Plantillas de Bases Prearmadas
  // =========================================================================

  mcp.registerResource(
    'airtable-templates',
    'sqlite://templates',
    {
      title: 'Plantillas de Bases Disponibles',
      description: 'Catálogo de plantillas listas para desplegar (crm, kanban, inventory).',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: publicAutomationJson({ templates: listBaseTemplates() }, null, 2),
        },
      ],
    }),
  );

  mcp.registerTool(
    'at_list_templates',
    {
      title: 'Listar Plantillas de Bases',
      description: 'Lista las plantillas prearmadas disponibles (crm, kanban, inventory).',
      inputSchema: z.object({}),
      outputSchema: z.object({
        templates: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async () =>
      jsonResult({
        templates: listBaseTemplates() as unknown as Array<Record<string, unknown>>,
      }),
  );

  mcp.registerTool(
    'at_apply_template',
    {
      title: 'Desplegar Plantilla de Base',
      description:
        'Crea una nueva Base lógica completa con tablas enlazadas, fórmulas, vistas y automatizaciones a partir de una plantilla (crm, kanban, inventory).',
      inputSchema: z.object({
        templateId: BaseTemplateIdSchema,
        baseId: z.string().min(1).optional(),
        baseName: z.string().min(1).optional(),
        includeSampleData: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        templateId: BaseTemplateIdSchema,
        base: z.record(z.string(), z.unknown()),
        tables: z.array(z.record(z.string(), z.unknown())),
        views: z.array(z.record(z.string(), z.unknown())),
        automations: z.array(z.record(z.string(), z.unknown())),
        seededRecords: z.record(z.string(), z.number()),
      }),
    },
    async (input) => {
      const targetBaseId = input.baseId ?? input.templateId;
      assertPermission(getPrincipal(), 'schema', { baseId: targetBaseId });
      const res = applyBaseTemplate(airtable, input);
      return jsonResult({
        templateId: res.templateId,
        base: res.base as unknown as Record<string, unknown>,
        tables: res.tables as unknown as Array<Record<string, unknown>>,
        views: res.views as unknown as Array<Record<string, unknown>>,
        automations: res.automations as unknown as Array<Record<string, unknown>>,
        seededRecords: res.seededRecords,
      });
    },
  );

  // =========================================================================
  // Exportación e Importación Completa de Bases (Esquema + Datos)
  // =========================================================================

  mcp.registerTool(
    'at_export_base',
    {
      title: 'Exportar Base Completa (Esquema + Datos)',
      description:
        'Exporta en formato BaseSnapshot v1.0 el esquema completo (tablas en orden topológico, 19 tipos, fórmulas, relaciones), vistas, automatizaciones (redactando secretos webhook), comentarios, páginas UI HTMX opcionales y datos.',
      inputSchema: z.object({
        baseId: z.string().min(1).default('default'),
        tables: z.array(z.string().min(1)).optional(),
        includeData: z.boolean().optional().default(true),
        includeViews: z.boolean().optional().default(true),
        includeAutomations: z.boolean().optional().default(true),
        includeComments: z.boolean().optional().default(false),
        includeUiPages: z.boolean().optional().default(false),
        maxRowsPerTable: z
          .number()
          .int()
          .min(1)
          .max(MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE)
          .optional()
          .default(MAX_SNAPSHOT_EXPORT_ROWS_PER_TABLE),
      }),
      outputSchema: z.object({
        snapshot: z.record(z.string(), z.unknown()),
        summary: z.record(z.string(), z.unknown()),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      assertPermission(p, 'read', { baseId: input.baseId });
      const schema = airtable.getBaseSchema(input.baseId);
      const targetTables = input.tables ?? schema.tables.map((t) => t.slug);
      for (const table of targetTables) {
        assertPermission(p, 'read', { baseId: input.baseId, table });
      }
      if (input.includeAutomations) {
        assertPermission(p, 'automations', { baseId: input.baseId });
      }
      const res = exportBaseSnapshot(
        { airtable, uiStore: surfaceOptions?.uiStore },
        input,
      );
      return jsonResult({
        snapshot: res.snapshot as unknown as Record<string, unknown>,
        summary: res.summary as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'at_import_base',
    {
      title: 'Importar o Clonar Base Completa (Esquema + Datos)',
      description:
        'Restaura o clona un BaseSnapshot v1.0 dentro de SQLite de forma transaccional (create_new, merge o replace), remapeando IDs relacionales (incluyendo ciclos y auto-enlaces), vistas, comentarios, UI y automatizaciones sin disparar triggers históricos.',
      inputSchema: z.object({
        snapshot: z.union([z.string().min(2), z.record(z.string(), z.unknown())]),
        targetBaseId: z.string().min(1).optional(),
        targetBaseName: z.string().min(1).optional(),
        mode: BaseSnapshotImportModeSchema.optional().default('create_new'),
        includeData: z.boolean().optional().default(true),
        includeViews: z.boolean().optional().default(true),
        includeAutomations: z.boolean().optional().default(true),
        includeComments: z.boolean().optional().default(true),
        includeUiPages: z.boolean().optional().default(false),
        uiSlugPrefix: z.string().max(32).optional(),
        dryRun: z.boolean().optional().default(false),
      }),
      outputSchema: z.object({
        dryRun: z.boolean(),
        baseId: z.string(),
        mode: BaseSnapshotImportModeSchema,
        createdBase: z.boolean(),
        tablesCreated: z.number(),
        tablesMerged: z.number(),
        fieldsAdded: z.number(),
        viewsCreated: z.number(),
        automationsCreated: z.number(),
        uiPagesCreated: z.number(),
        rowsImported: z.record(z.string(), z.number()),
        totalRowsImported: z.number(),
        commentsImported: z.number(),
        warnings: z.array(z.string()),
      }),
    },
    async (input) => {
      const p = getPrincipal();
      const parsed = parseBaseSnapshot(input.snapshot);
      assertImportBasePermissions(p, { airtable }, parsed, {
        targetBaseId: input.targetBaseId,
        mode: input.mode,
        includeData: input.includeData,
        includeViews: input.includeViews,
        includeAutomations: input.includeAutomations,
        includeComments: input.includeComments,
        includeUiPages: input.includeUiPages,
      });
      const result = importBaseSnapshot(
        {
          airtable,
          uiStore: surfaceOptions?.uiStore,
          allowPrivateWebhooks: surfaceOptions?.allowPrivateWebhooks,
        },
        {
          snapshot: parsed,
          targetBaseId: input.targetBaseId,
          targetBaseName: input.targetBaseName,
          mode: input.mode,
          includeData: input.includeData,
          includeViews: input.includeViews,
          includeAutomations: input.includeAutomations,
          includeComments: input.includeComments,
          includeUiPages: input.includeUiPages,
          uiSlugPrefix: input.uiSlugPrefix,
          dryRun: input.dryRun,
        },
      );
      return jsonResult(result as unknown as Record<string, unknown>);
    },
  );
}
