import * as z from 'zod/v4';
import {
  CrudOperationSchema,
  FilterConditionSchema,
  MatchTargetSchema,
  OrderBySchema,
} from '../types.js';

export const AirtableFieldTypeSchema = z.enum([
  'text',
  'long_text',
  'number',
  'currency',
  'percent',
  'checkbox',
  'single_select',
  'multi_select',
  'date',
  'datetime',
  'email',
  'url',
  'phone',
  'rating',
  'json',
  'link',
  'lookup',
  'rollup',
  'formula',
]);
export type AirtableFieldType = z.infer<typeof AirtableFieldTypeSchema>;

export const RollupAggregationSchema = z.enum([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'array_unique',
]);
export type RollupAggregation = z.infer<typeof RollupAggregationSchema>;

export const FieldOptionsSchema = z
  .object({
    choices: z.array(z.string().min(1)).optional(),
    currencySymbol: z.string().optional(),
    precision: z.number().int().min(0).max(10).optional(),
    max: z.number().int().min(1).max(10).optional(), // rating max (default 5)
    targetTable: z.string().min(1).optional(), // link
    targetBaseId: z.string().min(1).optional(), // defaults to the owning base
    onDelete: z.enum(['restrict','clear']).optional(), // link integrity policy
    multiple: z.boolean().optional(), // link multiple
    linkField: z.string().min(1).optional(), // lookup / rollup
    targetField: z.string().min(1).optional(), // lookup / rollup
    aggregation: RollupAggregationSchema.optional(), // rollup
    expression: z.string().min(1).optional(), // formula
  })
  .default({});
export type FieldOptions = z.infer<typeof FieldOptionsSchema>;

export const AirtableFieldInputSchema = z.object({
  name: z.string().min(1),
  type: AirtableFieldTypeSchema,
  required: z.boolean().optional().default(false),
  unique: z.boolean().optional().default(false),
  defaultValue: z.unknown().optional(),
  description: z.string().optional(),
  options: FieldOptionsSchema.optional(),
});
export type AirtableFieldInput = z.input<typeof AirtableFieldInputSchema>;

export interface AirtableFieldDefinition {
  id: string;
  baseId: string;
  tableSlug: string;
  name: string;
  type: AirtableFieldType;
  required: boolean;
  unique: boolean;
  defaultValue?: unknown;
  description?: string;
  options: FieldOptions;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface AirtableBase {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AirtableTable {
  id: string;
  baseId: string;
  slug: string;
  physicalTable: string;
  name: string;
  description?: string;
  primaryField: string;
  fields: AirtableFieldDefinition[];
  rowCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AirtableView {
  id: string;
  baseId: string;
  tableSlug: string;
  name: string;
  type: 'grid' | 'kanban' | 'list';
  filters: z.infer<typeof FilterConditionSchema>[];
  sorts: z.infer<typeof OrderBySchema>[];
  visibleFields?: string[];
  groupBy?: string;
  resourceUri: string;
  createdAt: string;
  updatedAt: string;
}

export interface AirtableComment {
  id: string;
  baseId: string;
  tableSlug: string;
  rowId: string;
  author: string;
  body: string;
  createdAt: string;
}

export const AutomationActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('update_record'),
    baseId: z.string().min(1).optional(),
    table: z.string().min(1),
    rowId: z.union([z.string(), z.number()]),
    data: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('create_record'),
    baseId: z.string().min(1).optional(),
    table: z.string().min(1),
    data: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('delete_record'),
    baseId: z.string().min(1).optional(),
    table: z.string().min(1),
    rowId: z.union([z.string(), z.number()]),
  }),
  z.object({
    type: z.literal('add_comment'),
    baseId: z.string().min(1).optional(),
    table: z.string().min(1).optional(),
    rowId: z.union([z.string(), z.number()]).optional(),
    author: z.string().min(1).default('automation'),
    body: z.string().min(1),
  }),
  z.object({
    type: z.literal('webhook'),
    url: z.url(),
    secret: z.string().min(1).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type AutomationAction = z.infer<typeof AutomationActionSchema>;

export const AutomationTriggerSchema = z.object({
  table: z.string().min(1),
  operations: z.array(CrudOperationSchema).min(1).default(['create', 'update']),
  filters: z.array(FilterConditionSchema).optional().default([]),
  changedFields: z.array(z.string().min(1)).optional(),
  matchTarget: MatchTargetSchema.optional().default('after'),
});
export type AutomationTrigger = z.infer<typeof AutomationTriggerSchema>;

export interface AirtableAutomation {
  id: string;
  baseId: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  maxDepth: number;
  resourceUri: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRun {
  id: string;
  automationId: string;
  eventId: string;
  status: 'success' | 'error' | 'skipped_depth';
  depth: number;
  actionsExecuted: number;
  error?: string;
  details?: Record<string, unknown>;
  executedAt: string;
}
