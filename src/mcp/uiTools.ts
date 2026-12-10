import * as z from 'zod/v4';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { isVirtualField } from '../airtable/fieldEngine.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import { assertPermission, canPerform, type AuthPrincipal } from '../auth/authTypes.js';
import { renderFormPage, renderViewPage } from '../ui/htmxRenderer.js';
import { createCsrfToken, resolveViewWritableFields } from '../ui/htmxRouter.js';
import type { EventHub } from '../events/eventHub.js';
import type { UiStore } from '../ui/uiStore.js';
import {
  CreateUiFormInputSchema,
  CreateUiPageInputSchema,
  UpdateUiPageInputSchema,
} from '../ui/uiTypes.js';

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

export function attachUiSurface(
  mcp: McpServer,
  uiStore: UiStore,
  airtable: AirtableEngine,
  getPrincipal: () => AuthPrincipal,
  hub?: EventHub,
): void {
  mcp.registerResource(
    'ui-pages-catalog',
    'sqlite://ui/pages',
    {
      title: 'Catálogo de Vistas y Formularios HTMX',
      description: 'Lista de vistas y formularios HTMX generados en el workspace actual.',
      mimeType: 'application/json',
    },
    async () => {
      const principal = getPrincipal();
      assertPermission(principal, 'read');
      const pages = uiStore
        .listPages()
        .filter((p) => canPerform(principal, 'read', { baseId: p.baseId, table: p.tableSlug }));
      return {
        contents: [
          {
            uri: 'sqlite://ui/pages',
            mimeType: 'application/json',
            text: JSON.stringify({ pages }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerResource(
    'ui-page-detail',
    new ResourceTemplate('sqlite://ui/pages/{slug}', {
      list: async () => {
        const principal = getPrincipal();
        if (!canPerform(principal, 'read')) return { resources: [] };
        return {
          resources: uiStore
            .listPages()
            .filter((p) => canPerform(principal, 'read', { baseId: p.baseId, table: p.tableSlug }))
            .map((p) => ({
              uri: `sqlite://ui/pages/${encodeURIComponent(p.slug)}`,
              name: `ui-${p.slug}`,
              title: p.title,
              mimeType: 'application/json',
            })),
        };
      },
    }),
    {
      title: 'Detalle de Página o Formulario HTMX',
      description: 'Configuración JSON de una página o formulario HTMX por slug.',
      mimeType: 'application/json',
    },
    async (_uri, { slug }) => {
      const slugStr = decodeURIComponent(String(slug));
      const page = uiStore.resolvePage(slugStr);
      if (!page) {
        throw new Error(`Página UI "${slugStr}" no encontrada.`);
      }
      assertPermission(getPrincipal(), 'read', { baseId: page.baseId, table: page.tableSlug });
      return {
        contents: [
          {
            uri: `sqlite://ui/pages/${encodeURIComponent(page.slug)}`,
            mimeType: 'application/json',
            text: JSON.stringify({ page }, null, 2),
          },
        ],
      };
    },
  );

  mcp.registerTool(
    'ui_create_form',
    {
      title: 'Crear Formulario HTMX',
      description:
        'Publica un formulario HTML/HTMX conectado a una tabla Airtable/SQLite con validación de tipos, CSRF HMAC, honeypot opcional y defaults ocultos.',
      inputSchema: CreateUiFormInputSchema,
      outputSchema: z.object({
        page: z.record(z.string(), z.unknown()),
        path: z.string(),
        workspacePathTemplate: z.string(),
      }),
    },
    async (input) => {
      assertPermission(getPrincipal(), 'schema', { baseId: input.baseId, table: input.table });
      const table = airtable.getTable(input.baseId, input.table);
      const fieldMap = new Map(table.fields.map((f) => [f.name, f]));

      for (const cfg of input.fields) {
        const def = fieldMap.get(cfg.name);
        if (!def) {
          throw new Error(
            `El campo "${cfg.name}" no existe en la tabla "${input.baseId}.${input.table}".`,
          );
        }
        if (isVirtualField(def.type)) {
          throw new Error(
            `El campo computado "${cfg.name}" (${def.type}) no puede incluirse como entrada de formulario.`,
          );
        }
      }

      const page = uiStore.createForm(input);
      hub?.notifyResourcesListChanged();
      return jsonResult({
        page: page as unknown as Record<string, unknown>,
        path: `/app/${page.slug}`,
        workspacePathTemplate: `/w/<workspaceId>/app/${page.slug}`,
      });
    },
  );

  mcp.registerTool(
    'ui_create_page',
    {
      title: 'Crear Vista Web HTMX (Tabla, Kanban o Lista)',
      description:
        'Publica una vista HTML/HTMX viva (tabla, tablero Kanban o tarjetas) con búsqueda, filtros forzados en servidor, refresco SSE en tiempo real y acciones opcionales.',
      inputSchema: CreateUiPageInputSchema,
      outputSchema: z.object({
        page: z.record(z.string(), z.unknown()),
        path: z.string(),
        workspacePathTemplate: z.string(),
      }),
    },
    async (input) => {
      assertPermission(getPrincipal(), 'schema', { baseId: input.baseId, table: input.table });
      const table = airtable.getTable(input.baseId, input.table);

      if (input.viewId) {
        const view = airtable.getView(input.viewId);
        if (!view || view.baseId !== input.baseId || view.tableSlug !== input.table) {
          throw new Error(
            `La vista "${input.viewId}" no existe o no pertenece a "${input.baseId}.${input.table}".`,
          );
        }
      }

      if (input.visibleFields) {
        const tableFieldNames = new Set(['id', ...table.fields.map((f) => f.name)]);
        for (const vf of input.visibleFields) {
          if (!tableFieldNames.has(vf)) {
            throw new Error(`El campo visible "${vf}" no existe en "${input.baseId}.${input.table}".`);
          }
        }
      }

      if (input.type === 'kanban') {
        const targetGroup =
          input.groupBy ?? table.fields.find((f) => f.type === 'single_select')?.name;
        if (!targetGroup || !table.fields.some((f) => f.name === targetGroup)) {
          throw new Error(
            'Las vistas Kanban requieren un campo groupBy válido (preferiblemente single_select).',
          );
        }
      }

      const page = uiStore.createPage(input);
      hub?.notifyResourcesListChanged();
      return jsonResult({
        page: page as unknown as Record<string, unknown>,
        path: `/app/${page.slug}`,
        workspacePathTemplate: `/w/<workspaceId>/app/${page.slug}`,
      });
    },
  );

  mcp.registerTool(
    'ui_list_pages',
    {
      title: 'Listar Páginas y Formularios HTMX',
      description: 'Lista todas las páginas, vistas y formularios HTMX configurados en el workspace.',
      inputSchema: z.object({
        baseId: z.string().optional(),
        table: z.string().optional(),
        type: z.enum(['form', 'table', 'kanban', 'list']).optional(),
      }),
      outputSchema: z.object({
        pages: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    async (input) => {
      const principal = getPrincipal();
      assertPermission(principal, 'read', { baseId: input.baseId, table: input.table });
      const pages = uiStore
        .listPages({
          baseId: input.baseId,
          tableSlug: input.table,
          type: input.type,
        })
        .filter((p) => canPerform(principal, 'read', { baseId: p.baseId, table: p.tableSlug }));
      return jsonResult({
        pages: pages as unknown as Record<string, unknown>[],
      });
    },
  );

  mcp.registerTool(
    'ui_get_page',
    {
      title: 'Obtener Configuración de Página HTMX',
      description: 'Devuelve la configuración completa de una vista o formulario por slug o id.',
      inputSchema: z.object({
        page: z.string().min(1),
      }),
      outputSchema: z.object({
        page: z.record(z.string(), z.unknown()),
        path: z.string(),
      }),
    },
    async ({ page: idOrSlug }) => {
      const page = uiStore.resolvePage(idOrSlug);
      if (!page) {
        throw new Error(`La página UI "${idOrSlug}" no existe.`);
      }
      assertPermission(getPrincipal(), 'read', { baseId: page.baseId, table: page.tableSlug });
      return jsonResult({
        page: page as unknown as Record<string, unknown>,
        path: `/app/${page.slug}`,
      });
    },
  );

  mcp.registerTool(
    'ui_update_page',
    {
      title: 'Actualizar Página o Formulario HTMX',
      description:
        'Modifica título, descripción, filtros forzados, campos, tema, habilitación (enabled) o permisos de una página/formulario HTMX.',
      inputSchema: z.object({
        page: z.string().min(1),
        patch: UpdateUiPageInputSchema,
      }),
      outputSchema: z.object({
        page: z.record(z.string(), z.unknown()),
      }),
    },
    async ({ page: idOrSlug, patch }) => {
      const existing = uiStore.resolvePage(idOrSlug);
      if (!existing) {
        throw new Error(`La página UI "${idOrSlug}" no existe.`);
      }
      assertPermission(getPrincipal(), 'schema', {
        baseId: existing.baseId,
        table: existing.tableSlug,
      });

      const table = airtable.getTable(existing.baseId, existing.tableSlug);
      const fieldMap = new Map(table.fields.map((f) => [f.name, f]));

      if (patch.fields) {
        for (const cfg of patch.fields) {
          const def = fieldMap.get(cfg.name);
          if (!def) {
            throw new Error(
              `El campo "${cfg.name}" no existe en la tabla "${existing.baseId}.${existing.tableSlug}".`,
            );
          }
          if (isVirtualField(def.type)) {
            throw new Error(
              `El campo computado "${cfg.name}" (${def.type}) no puede incluirse como entrada de formulario.`,
            );
          }
        }
      }

      if (patch.viewId) {
        const view = airtable.getView(patch.viewId);
        if (!view || view.baseId !== existing.baseId || view.tableSlug !== existing.tableSlug) {
          throw new Error(
            `La vista "${patch.viewId}" no existe o no pertenece a "${existing.baseId}.${existing.tableSlug}".`,
          );
        }
      }

      if (patch.visibleFields) {
        for (const vf of patch.visibleFields) {
          if (vf !== 'id' && !fieldMap.has(vf)) {
            throw new Error(
              `El campo visible "${vf}" no existe en la tabla "${existing.baseId}.${existing.tableSlug}".`,
            );
          }
        }
      }

      if (patch.groupBy && !fieldMap.has(patch.groupBy)) {
        throw new Error(
          `El campo groupBy "${patch.groupBy}" no existe en la tabla "${existing.baseId}.${existing.tableSlug}".`,
        );
      }

      const updated = uiStore.updatePage(existing.id, patch);
      hub?.notifyResourceUpdated(`sqlite://ui/pages/${encodeURIComponent(updated.slug)}`);
      return jsonResult({
        page: updated as unknown as Record<string, unknown>,
      });
    },
  );

  mcp.registerTool(
    'ui_delete_page',
    {
      annotations: {readOnlyHint:false, destructiveHint:false},
      title: 'Eliminar Página o Formulario HTMX',
      description: 'Envía una vista o formulario HTMX a la papelera recuperable por slug o id.',
      inputSchema: z.object({
        page: z.string().min(1),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string().optional(),
        slug: z.string().optional(),
      }),
    },
    async ({ page: idOrSlug }) => {
      const existing = uiStore.resolvePage(idOrSlug);
      if (!existing) {
        assertPermission(getPrincipal(), 'schema');
        return jsonResult({ deleted: false });
      }
      assertPermission(getPrincipal(), 'schema', {
        baseId: existing.baseId,
        table: existing.tableSlug,
      });
      const deleted = uiStore.deletePage(existing.id);
      if (deleted.deleted) {
        hub?.notifyResourcesListChanged();
      }
      return jsonResult(deleted);
    },
  );

  mcp.registerTool(
    'ui_render_preview',
    {
      title: 'Previsualizar HTML HTMX Generado',
      description:
        'Renderiza en seco el documento HTML/HTMX completo de una vista o formulario sin necesidad de navegador externo.',
      inputSchema: z.object({
        page: z.string().min(1),
        basePath: z.string().optional().default('/app'),
      }),
      outputSchema: z.object({
        slug: z.string(),
        type: z.string(),
        html: z.string(),
      }),
    },
    async ({ page: idOrSlug, basePath }) => {
      const page = uiStore.resolvePage(idOrSlug);
      if (!page) {
        throw new Error(`La página UI "${idOrSlug}" no existe.`);
      }
      assertPermission(getPrincipal(), 'read', { baseId: page.baseId, table: page.tableSlug });
      const table = airtable.getTable(page.baseId, page.tableSlug);
      const csrfToken = createCsrfToken(uiStore.getCsrfSecret(), page.slug);
      const safeBasePath = /^(\/w\/[A-Za-z0-9_-]{1,64})?\/app$/.test(basePath) ? basePath : '/app';

      const principal = getPrincipal();
      let html: string;
      if (page.type === 'form') {
        html = renderFormPage({ page, table, airtable, principal, csrfToken, basePath: safeBasePath });
      } else {
        const view = page.viewId ? airtable.getView(page.viewId) : null;
        const filters = [...(view?.filters ?? []), ...page.forcedFilters];
        const sorts = page.sorts.length > 0 ? page.sorts : (view?.sorts ?? []);
        const canExpand = airtable
          .getLinkTargetTables(page.baseId, page.tableSlug)
          .every((target) => canPerform(principal, 'read', { baseId: page.baseId, table: target }));
        const visibleFields = page.visibleFields
          ? [
              ...new Set([
                ...page.visibleFields,
                ...(page.type === 'kanban' && page.groupBy ? [page.groupBy] : []),
              ]),
            ]
          : view?.visibleFields;
        const writableFieldNames = resolveViewWritableFields(
          table,
          page,
          filters,
          view?.visibleFields,
        );
        const readRes = airtable.readRecords(page.baseId, page.tableSlug, {
          filters,
          sorts,
          visibleFields,
          limit: page.pageSize,
          offset: 0,
          expandLinks: canExpand,
        });
        html = renderViewPage({
          page,
          table,
          airtable,
          principal,
          viewVisibleFields: view?.visibleFields,
          writableFieldNames,
          rows: readRes.rows,
          total: readRes.total,
          limit: page.pageSize,
          offset: 0,
          searchQuery: '',
          csrfToken,
          basePath: safeBasePath,
        });
      }

      return jsonResult({
        slug: page.slug,
        type: page.type,
        html,
      });
    },
  );
}
