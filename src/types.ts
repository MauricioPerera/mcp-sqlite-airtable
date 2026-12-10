import * as z from 'zod/v4';

export const CrudOperationSchema = z.enum(['create', 'update', 'delete']);
export type CrudOperation = z.infer<typeof CrudOperationSchema>;

export const FilterOperatorSchema = z.enum([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'is_null',
  'is_not_null',
]);
export type FilterOperator = z.infer<typeof FilterOperatorSchema>;

export const FilterConditionSchema = z.object({
  column: z.string().min(1),
  operator: FilterOperatorSchema,
  value: z.unknown().optional(),
});
export type FilterCondition = z.infer<typeof FilterConditionSchema>;

export const MatchTargetSchema = z.enum(['after', 'before', 'any']).default('any');
export type MatchTarget = z.infer<typeof MatchTargetSchema>;

export const ColumnDefinitionSchema = z.object({
  name: z.string().min(1),
  type: z.enum(['TEXT', 'INTEGER', 'REAL', 'BLOB', 'NUMERIC']),
  primaryKey: z.boolean().optional(),
  autoIncrement: z.boolean().optional(),
  notNull: z.boolean().optional(),
  unique: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});
export type ColumnDefinition = z.infer<typeof ColumnDefinitionSchema>;

export const OrderBySchema = z.object({
  column: z.string().min(1),
  direction: z.enum(['asc', 'desc']).default('asc'),
});
export type OrderBy = z.infer<typeof OrderBySchema>;

export interface DbEventRecord {
  volatile?: true;
  seq: number;
  eventId: string;
  table: string;
  operation: CrudOperation;
  rowId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changedFields: string[];
  timestamp: string;
}

export interface EventSubscription {
  ownerId?: string;
  id: string;
  name?: string;
  table: string;
  operations: CrudOperation[];
  filters: FilterCondition[];
  changedFields?: string[];
  matchTarget: MatchTarget;
  webhookUrl?: string;
  webhookSecret?: string;
  expiresAt?: string;
  lastSeq: number;
  resourceUri: string;
  createdAt: string;
  updatedAt: string;
}

export interface EventOccurrence {
  volatile?: true;
  eventId: string;
  name: string;
  timestamp: string;
  data: {
    table: string;
    operation: CrudOperation;
    rowId: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    changedFields: string[];
  };
  cursor: string;
}

export interface TableColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: boolean;
  defaultValue: unknown;
  pk: number;
}

export interface TableInfo {
  name: string;
  primaryKey: string | null;
  rowCount: number;
  columns: TableColumnInfo[];
}

export function encodeCursor(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`Invalid cursor sequence: ${seq}`);
  }
  return Buffer.from(JSON.stringify({ seq }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor?: string): number {
  if (cursor === undefined || cursor === '') {
    return 0;
  }
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'seq' in parsed &&
      typeof (parsed as { seq: unknown }).seq === 'number' &&
      Number.isInteger((parsed as { seq: number }).seq) &&
      (parsed as { seq: number }).seq >= 0
    ) {
      return (parsed as { seq: number }).seq;
    }
  } catch {
    // Fall through to unified error below
  }
  throw new Error('Invalid event cursor');
}
