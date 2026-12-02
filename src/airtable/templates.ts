import * as z from 'zod/v4';
import type { AirtableEngine } from './airtableEngine.js';
import type {
  AirtableAutomation,
  AirtableBase,
  AirtableTable,
  AirtableView,
} from './types.js';

export const BaseTemplateIdSchema = z.enum(['crm', 'kanban', 'inventory']);
export type BaseTemplateId = z.infer<typeof BaseTemplateIdSchema>;

export interface BaseTemplateSummary {
  id: BaseTemplateId;
  name: string;
  description: string;
  tables: string[];
  views: string[];
  automations: string[];
}

export interface ApplyBaseTemplateInput {
  templateId: BaseTemplateId;
  baseId?: string;
  baseName?: string;
  includeSampleData?: boolean;
}

export interface ApplyBaseTemplateResult {
  templateId: BaseTemplateId;
  base: AirtableBase;
  tables: AirtableTable[];
  views: AirtableView[];
  automations: AirtableAutomation[];
  seededRecords: Record<string, number>;
}

const TEMPLATE_CATALOG: BaseTemplateSummary[] = [
  {
    id: 'crm',
    name: 'CRM Comercial',
    description:
      'Gestión de cuentas, contactos, oportunidades con fórmula ponderada, rollups de pipeline, vista Kanban y registro automático de cierres ganados.',
    tables: ['accounts', 'contacts', 'deals', 'activities'],
    views: ['Pipeline Kanban', 'Oportunidades Ganadas', 'Cuentas Enterprise'],
    automations: ['Registrar cierre ganado'],
  },
  {
    id: 'kanban',
    name: 'Tablero Kanban & Sprints',
    description:
      'Gestión ágil de sprints y tareas con puntos, etiquetas multi_select, rollup de carga comprometida, vista Kanban y alertas de bloqueo.',
    tables: ['sprints', 'tasks'],
    views: ['Tablero Kanban', 'Bloqueadas', 'Alta Prioridad'],
    automations: ['Alertar tarea bloqueada'],
  },
  {
    id: 'inventory',
    name: 'Inventario & Proveedores',
    description:
      'Catálogo de productos con proveedores enlazados, fórmulas de margen/valor/reposición, vista de stock bajo y alertas automáticas.',
    tables: ['suppliers', 'products', 'restock_alerts'],
    views: ['Stock Bajo', 'Catálogo por Categoría', 'Alertas Abiertas'],
    automations: ['Crear alerta de reposición'],
  },
];

export function listBaseTemplates(): BaseTemplateSummary[] {
  return TEMPLATE_CATALOG.map((t) => ({
    ...t,
    tables: [...t.tables],
    views: [...t.views],
    automations: [...t.automations],
  }));
}

function applyCrmTemplate(
  airtable: AirtableEngine,
  baseId: string,
  baseName: string,
  includeSampleData: boolean,
): ApplyBaseTemplateResult {
  const base = airtable.createBase(
    baseId,
    baseName,
    'Base CRM generada desde plantilla oficial',
  );

  airtable.createTable({
    baseId,
    slug: 'accounts',
    name: 'Cuentas',
    primaryField: 'name',
    fields: [
      { name: 'name', type: 'text', required: true, unique: true },
      { name: 'industry', type: 'text' },
      {
        name: 'tier',
        type: 'single_select',
        options: { choices: ['standard', 'growth', 'enterprise'] },
        defaultValue: 'standard',
      },
      {
        name: 'tags',
        type: 'multi_select',
        options: { choices: ['b2b', 'latam', 'saas', 'strategic'] },
      },
      { name: 'active', type: 'checkbox', defaultValue: true },
      { name: 'rating', type: 'rating', options: { max: 5 } },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'contacts',
    name: 'Contactos',
    primaryField: 'full_name',
    fields: [
      { name: 'full_name', type: 'text', required: true },
      { name: 'email', type: 'email', required: true, unique: true },
      { name: 'phone', type: 'phone' },
      {
        name: 'account',
        type: 'link',
        options: { targetTable: 'accounts', multiple: false },
      },
      {
        name: 'account_tier',
        type: 'lookup',
        options: { linkField: 'account', targetField: 'tier' },
      },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'deals',
    name: 'Oportunidades',
    primaryField: 'title',
    fields: [
      { name: 'title', type: 'text', required: true },
      {
        name: 'account',
        type: 'link',
        options: { targetTable: 'accounts', multiple: false },
      },
      {
        name: 'contact',
        type: 'link',
        options: { targetTable: 'contacts', multiple: false },
      },
      {
        name: 'stage',
        type: 'single_select',
        options: { choices: ['lead', 'qualified', 'proposal', 'won', 'lost'] },
        defaultValue: 'lead',
      },
      { name: 'amount', type: 'currency', required: true },
      { name: 'probability', type: 'percent', defaultValue: 0.25 },
      {
        name: 'account_name',
        type: 'lookup',
        options: { linkField: 'account', targetField: 'name' },
      },
      {
        name: 'weighted_amount',
        type: 'formula',
        options: { expression: 'ROUND(amount * probability, 2)' },
      },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'activities',
    name: 'Actividades',
    primaryField: 'summary',
    fields: [
      { name: 'summary', type: 'text', required: true },
      {
        name: 'type',
        type: 'single_select',
        options: { choices: ['call', 'email', 'meeting', 'note'] },
        defaultValue: 'note',
      },
      {
        name: 'deal',
        type: 'link',
        options: { targetTable: 'deals', multiple: false },
      },
      { name: 'occurred_at', type: 'datetime' },
    ],
  });

  // Agregar enlaces inversos y rollups en accounts
  airtable.addField(baseId, 'accounts', {
    name: 'deals_linked',
    type: 'link',
    options: { targetTable: 'deals', multiple: true },
  });
  airtable.addField(baseId, 'accounts', {
    name: 'deal_count',
    type: 'rollup',
    options: { linkField: 'deals_linked', aggregation: 'count' },
  });
  airtable.addField(baseId, 'accounts', {
    name: 'pipeline_total',
    type: 'rollup',
    options: { linkField: 'deals_linked', targetField: 'amount', aggregation: 'sum' },
  });

  const views: AirtableView[] = [
    airtable.createView({
      baseId,
      tableSlug: 'deals',
      name: 'Pipeline Kanban',
      type: 'kanban',
      groupBy: 'stage',
      sorts: [{ column: 'amount', direction: 'desc' }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'deals',
      name: 'Oportunidades Ganadas',
      type: 'grid',
      filters: [{ column: 'stage', operator: 'eq', value: 'won' }],
      sorts: [{ column: 'amount', direction: 'desc' }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'accounts',
      name: 'Cuentas Enterprise',
      type: 'grid',
      filters: [{ column: 'tier', operator: 'eq', value: 'enterprise' }],
    }),
  ];

  const automations: AirtableAutomation[] = [
    airtable.automations.createAutomation({
      baseId,
      name: 'Registrar cierre ganado',
      trigger: {
        table: 'deals',
        operations: ['create', 'update'],
        filters: [{ column: 'stage', operator: 'eq', value: 'won' }],
        matchTarget: 'after',
      },
      actions: [
        {
          type: 'create_record',
          table: 'activities',
          data: {
            summary: 'Deal ganado: {{after.title}} por {{after.amount}}',
            type: 'note',
            deal: '{{event.rowId}}',
            occurred_at: '{{now}}',
          },
        },
        {
          type: 'add_comment',
          author: 'crm-bot',
          body: 'Cierre ganado registrado automáticamente ({{after.amount}}).',
        },
      ],
    }),
  ];

  const seededRecords: Record<string, number> = {
    accounts: 0,
    contacts: 0,
    deals: 0,
    activities: 0,
  };

  if (includeSampleData) {
    const acc1 = airtable.createRecord(baseId, 'accounts', {
      name: 'Acme Latam',
      industry: 'SaaS',
      tier: 'enterprise',
      tags: ['b2b', 'latam'],
      active: true,
      rating: 5,
    }).row;
    const acc2 = airtable.createRecord(baseId, 'accounts', {
      name: 'Nova Retail',
      industry: 'Ecommerce',
      tier: 'growth',
      tags: ['b2b'],
      active: true,
      rating: 4,
    }).row;
    seededRecords.accounts = 2;

    const c1 = airtable.createRecord(baseId, 'contacts', {
      full_name: 'Sofía Méndez',
      email: 'sofia@acmelatam.example',
      phone: '+52-55-0101',
      account: acc1.id,
    }).row;
    const c2 = airtable.createRecord(baseId, 'contacts', {
      full_name: 'Carlos Ruiz',
      email: 'carlos@novaretail.example',
      phone: '+52-55-0202',
      account: acc2.id,
    }).row;
    seededRecords.contacts = 2;

    const d1 = airtable.createRecord(baseId, 'deals', {
      title: 'Licencia Enterprise Anual',
      account: acc1.id,
      contact: c1.id,
      stage: 'won',
      amount: 12000,
      probability: 1,
    }).row;
    const d2 = airtable.createRecord(baseId, 'deals', {
      title: 'Expansión Analytics',
      account: acc1.id,
      contact: c1.id,
      stage: 'proposal',
      amount: 5000,
      probability: 0.6,
    }).row;
    const d3 = airtable.createRecord(baseId, 'deals', {
      title: 'Piloto Omnicanal',
      account: acc2.id,
      contact: c2.id,
      stage: 'qualified',
      amount: 3000,
      probability: 0.4,
    }).row;
    seededRecords.deals = 3;

    airtable.updateRecord(baseId, 'accounts', acc1.id as number, {
      deals_linked: [d1.id, d2.id],
    });
    airtable.updateRecord(baseId, 'accounts', acc2.id as number, {
      deals_linked: [d3.id],
    });
    seededRecords.activities = airtable.readRecords(baseId, 'activities').total;
  }

  return {
    templateId: 'crm',
    base,
    tables: airtable.listTables(baseId),
    views,
    automations,
    seededRecords,
  };
}

function applyKanbanTemplate(
  airtable: AirtableEngine,
  baseId: string,
  baseName: string,
  includeSampleData: boolean,
): ApplyBaseTemplateResult {
  const base = airtable.createBase(
    baseId,
    baseName,
    'Base Kanban y Sprints generada desde plantilla oficial',
  );

  airtable.createTable({
    baseId,
    slug: 'sprints',
    name: 'Sprints',
    primaryField: 'name',
    fields: [
      { name: 'name', type: 'text', required: true, unique: true },
      {
        name: 'status',
        type: 'single_select',
        options: { choices: ['planned', 'active', 'closed'] },
        defaultValue: 'planned',
      },
      { name: 'start_date', type: 'date' },
      { name: 'end_date', type: 'date' },
      { name: 'capacity_points', type: 'number', defaultValue: 40 },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'tasks',
    name: 'Tareas',
    primaryField: 'title',
    fields: [
      { name: 'code', type: 'text', required: true, unique: true },
      { name: 'title', type: 'text', required: true },
      { name: 'description', type: 'long_text' },
      {
        name: 'status',
        type: 'single_select',
        options: { choices: ['backlog', 'todo', 'in_progress', 'review', 'done'] },
        defaultValue: 'todo',
      },
      {
        name: 'priority',
        type: 'single_select',
        options: { choices: ['low', 'medium', 'high', 'urgent'] },
        defaultValue: 'medium',
      },
      { name: 'points', type: 'number', defaultValue: 3 },
      { name: 'assignee', type: 'text' },
      {
        name: 'labels',
        type: 'multi_select',
        options: { choices: ['backend', 'mcp', 'sqlite', 'docs', 'bug'] },
      },
      { name: 'blocked', type: 'checkbox', defaultValue: false },
      {
        name: 'sprint',
        type: 'link',
        options: { targetTable: 'sprints', multiple: false },
      },
      {
        name: 'sprint_name',
        type: 'lookup',
        options: { linkField: 'sprint', targetField: 'name' },
      },
      {
        name: 'effort_badge',
        type: 'formula',
        options: {
          expression:
            'IF(points >= 8, "XL", IF(points >= 5, "L", IF(points >= 3, "M", "S")))',
        },
      },
    ],
  });

  airtable.addField(baseId, 'sprints', {
    name: 'sprint_tasks',
    type: 'link',
    options: { targetTable: 'tasks', multiple: true },
  });
  airtable.addField(baseId, 'sprints', {
    name: 'task_count',
    type: 'rollup',
    options: { linkField: 'sprint_tasks', aggregation: 'count' },
  });
  airtable.addField(baseId, 'sprints', {
    name: 'committed_points',
    type: 'rollup',
    options: { linkField: 'sprint_tasks', targetField: 'points', aggregation: 'sum' },
  });

  const views: AirtableView[] = [
    airtable.createView({
      baseId,
      tableSlug: 'tasks',
      name: 'Tablero Kanban',
      type: 'kanban',
      groupBy: 'status',
      sorts: [{ column: 'points', direction: 'desc' }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'tasks',
      name: 'Bloqueadas',
      type: 'grid',
      filters: [{ column: 'blocked', operator: 'eq', value: true }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'tasks',
      name: 'Alta Prioridad',
      type: 'grid',
      filters: [{ column: 'priority', operator: 'in', value: ['high', 'urgent'] }],
    }),
  ];

  const automations: AirtableAutomation[] = [
    airtable.automations.createAutomation({
      baseId,
      name: 'Alertar tarea bloqueada',
      trigger: {
        table: 'tasks',
        operations: ['update'],
        changedFields: ['blocked'],
        filters: [{ column: 'blocked', operator: 'eq', value: true }],
        matchTarget: 'after',
      },
      actions: [
        {
          type: 'add_comment',
          author: 'kanban-bot',
          body: 'Tarea {{after.code}} marcada como bloqueada.',
        },
      ],
    }),
  ];

  const seededRecords: Record<string, number> = {
    sprints: 0,
    tasks: 0,
  };

  if (includeSampleData) {
    const sp = airtable.createRecord(baseId, 'sprints', {
      name: 'Sprint 01',
      status: 'active',
      start_date: '2026-12-01',
      end_date: '2026-12-15',
      capacity_points: 30,
    }).row;
    seededRecords.sprints = 1;

    const t1 = airtable.createRecord(baseId, 'tasks', {
      code: 'KAN-1',
      title: 'Configurar esquema multi-base',
      status: 'done',
      priority: 'high',
      points: 5,
      assignee: 'agente-core',
      labels: ['sqlite', 'mcp'],
      blocked: false,
      sprint: sp.id,
    }).row;
    const t2 = airtable.createRecord(baseId, 'tasks', {
      code: 'KAN-2',
      title: 'Implementar suscripciones SSE',
      status: 'in_progress',
      priority: 'urgent',
      points: 8,
      assignee: 'agente-events',
      labels: ['backend', 'mcp'],
      blocked: false,
      sprint: sp.id,
    }).row;
    const t3 = airtable.createRecord(baseId, 'tasks', {
      code: 'KAN-3',
      title: 'Documentar arquitectura',
      status: 'todo',
      priority: 'medium',
      points: 2,
      assignee: 'agente-docs',
      labels: ['docs'],
      blocked: false,
      sprint: sp.id,
    }).row;
    seededRecords.tasks = 3;

    airtable.updateRecord(baseId, 'sprints', sp.id as number, {
      sprint_tasks: [t1.id, t2.id, t3.id],
    });
  }

  return {
    templateId: 'kanban',
    base,
    tables: airtable.listTables(baseId),
    views,
    automations,
    seededRecords,
  };
}

function applyInventoryTemplate(
  airtable: AirtableEngine,
  baseId: string,
  baseName: string,
  includeSampleData: boolean,
): ApplyBaseTemplateResult {
  const base = airtable.createBase(
    baseId,
    baseName,
    'Base de Inventario y Proveedores generada desde plantilla oficial',
  );

  airtable.createTable({
    baseId,
    slug: 'suppliers',
    name: 'Proveedores',
    primaryField: 'name',
    fields: [
      { name: 'name', type: 'text', required: true },
      { name: 'email', type: 'email', required: true, unique: true },
      { name: 'website', type: 'url' },
      { name: 'rating', type: 'rating', options: { max: 5 } },
      { name: 'active', type: 'checkbox', defaultValue: true },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'products',
    name: 'Productos',
    primaryField: 'name',
    fields: [
      { name: 'sku', type: 'text', required: true, unique: true },
      { name: 'name', type: 'text', required: true },
      {
        name: 'category',
        type: 'single_select',
        options: { choices: ['hardware', 'peripherals', 'accessories', 'licenses'] },
      },
      {
        name: 'supplier',
        type: 'link',
        options: { targetTable: 'suppliers', multiple: false },
      },
      {
        name: 'supplier_name',
        type: 'lookup',
        options: { linkField: 'supplier', targetField: 'name' },
      },
      { name: 'unit_cost', type: 'currency', required: true },
      { name: 'unit_price', type: 'currency', required: true },
      { name: 'stock', type: 'number', required: true },
      { name: 'reorder_point', type: 'number', defaultValue: 5 },
      {
        name: 'margin',
        type: 'formula',
        options: { expression: 'ROUND(unit_price - unit_cost, 2)' },
      },
      {
        name: 'inventory_value',
        type: 'formula',
        options: { expression: 'ROUND(stock * unit_cost, 2)' },
      },
      {
        name: 'needs_restock',
        type: 'formula',
        options: { expression: 'stock <= reorder_point' },
      },
    ],
  });

  airtable.createTable({
    baseId,
    slug: 'restock_alerts',
    name: 'Alertas de Reposición',
    primaryField: 'sku',
    fields: [
      { name: 'sku', type: 'text', required: true },
      { name: 'product_name', type: 'text', required: true },
      { name: 'current_stock', type: 'number', required: true },
      {
        name: 'status',
        type: 'single_select',
        options: { choices: ['open', 'ordered', 'resolved'] },
        defaultValue: 'open',
      },
    ],
  });

  const views: AirtableView[] = [
    airtable.createView({
      baseId,
      tableSlug: 'products',
      name: 'Stock Bajo',
      type: 'grid',
      filters: [{ column: 'needs_restock', operator: 'eq', value: true }],
      sorts: [{ column: 'stock', direction: 'asc' }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'products',
      name: 'Catálogo por Categoría',
      type: 'kanban',
      groupBy: 'category',
      sorts: [{ column: 'name', direction: 'asc' }],
    }),
    airtable.createView({
      baseId,
      tableSlug: 'restock_alerts',
      name: 'Alertas Abiertas',
      type: 'grid',
      filters: [{ column: 'status', operator: 'eq', value: 'open' }],
    }),
  ];

  const automations: AirtableAutomation[] = [
    airtable.automations.createAutomation({
      baseId,
      name: 'Crear alerta de reposición',
      trigger: {
        table: 'products',
        operations: ['create', 'update'],
        filters: [{ column: 'needs_restock', operator: 'eq', value: true }],
        matchTarget: 'after',
      },
      actions: [
        {
          type: 'create_record',
          table: 'restock_alerts',
          data: {
            sku: '{{after.sku}}',
            product_name: '{{after.name}}',
            current_stock: '{{after.stock}}',
            status: 'open',
          },
        },
      ],
    }),
  ];

  const seededRecords: Record<string, number> = {
    suppliers: 0,
    products: 0,
    restock_alerts: 0,
  };

  if (includeSampleData) {
    const s1 = airtable.createRecord(baseId, 'suppliers', {
      name: 'TechDistro MX',
      email: 'pedidos@techdistro.example',
      website: 'https://techdistro.example',
      rating: 5,
      active: true,
    }).row;
    const s2 = airtable.createRecord(baseId, 'suppliers', {
      name: 'CloudParts Global',
      email: 'sales@cloudparts.example',
      website: 'https://cloudparts.example',
      rating: 4,
      active: true,
    }).row;
    seededRecords.suppliers = 2;

    airtable.createRecord(baseId, 'products', {
      sku: 'HW-100',
      name: 'Mini Server ARM',
      category: 'hardware',
      supplier: s1.id,
      unit_cost: 220,
      unit_price: 350,
      stock: 15,
      reorder_point: 5,
    });
    airtable.createRecord(baseId, 'products', {
      sku: 'PER-200',
      name: 'Teclado Mecánico Pro',
      category: 'peripherals',
      supplier: s2.id,
      unit_cost: 45,
      unit_price: 95,
      stock: 2,
      reorder_point: 5,
    });
    airtable.createRecord(baseId, 'products', {
      sku: 'ACC-300',
      name: 'Cable USB-C 2m',
      category: 'accessories',
      supplier: s2.id,
      unit_cost: 4,
      unit_price: 15,
      stock: 40,
      reorder_point: 10,
    });
    seededRecords.products = 3;
    seededRecords.restock_alerts = airtable.readRecords(baseId, 'restock_alerts').total;
  }

  return {
    templateId: 'inventory',
    base,
    tables: airtable.listTables(baseId),
    views,
    automations,
    seededRecords,
  };
}

export function applyBaseTemplate(
  airtable: AirtableEngine,
  input: ApplyBaseTemplateInput,
): ApplyBaseTemplateResult {
  const templateMeta = TEMPLATE_CATALOG.find((t) => t.id === input.templateId);
  if (!templateMeta) {
    throw new Error(`Plantilla desconocida: "${input.templateId}".`);
  }
  const baseId = input.baseId ?? input.templateId;
  const baseName = input.baseName ?? templateMeta.name;
  const includeSampleData = input.includeSampleData ?? false;

  switch (input.templateId) {
    case 'crm':
      return applyCrmTemplate(airtable, baseId, baseName, includeSampleData);
    case 'kanban':
      return applyKanbanTemplate(airtable, baseId, baseName, includeSampleData);
    case 'inventory':
      return applyInventoryTemplate(airtable, baseId, baseName, includeSampleData);
  }
}
