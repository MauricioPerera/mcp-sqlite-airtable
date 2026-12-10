import {
  type DbEventRecord,
  type EventOccurrence,
  type EventSubscription,
  type FilterCondition,
  encodeCursor,
} from '../types.js';

function normalizeComparable(value: unknown): unknown {
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  const left = normalizeComparable(a);
  const right = normalizeComparable(b);
  if (left === right) {
    return true;
  }
  if (
    typeof left === 'object' &&
    left !== null &&
    typeof right === 'object' &&
    right !== null
  ) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return false;
}

function compareOrdered(a: unknown, b: unknown): number | null {
  if (a === null || a === undefined || b === null || b === undefined) {
    return null;
  }
  const left = normalizeComparable(a);
  const right = normalizeComparable(b);
  if (typeof left === 'number' && typeof right === 'number') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  const leftNum = Number(left);
  const rightNum = Number(right);
  if (!Number.isNaN(leftNum) && !Number.isNaN(rightNum) && left !== '' && right !== '') {
    return leftNum < rightNum ? -1 : leftNum > rightNum ? 1 : 0;
  }
  const leftStr = String(left);
  const rightStr = String(right);
  return leftStr < rightStr ? -1 : leftStr > rightStr ? 1 : 0;
}

export function matchesFilterCondition(
  row: Record<string, unknown> | null,
  cond: FilterCondition,
): boolean {
  if (!row) {
    return false;
  }
  const actual = row[cond.column];

  switch (cond.operator) {
    case 'eq': {
      if (cond.value === null || cond.value === undefined) {
        return actual === null || actual === undefined;
      }
      return valuesEqual(actual, cond.value);
    }
    case 'neq': {
      if (cond.value === null || cond.value === undefined) {
        return actual !== null && actual !== undefined;
      }
      return !valuesEqual(actual, cond.value);
    }
    case 'gt': {
      const cmp = compareOrdered(actual, cond.value);
      return cmp !== null && cmp > 0;
    }
    case 'gte': {
      const cmp = compareOrdered(actual, cond.value);
      return cmp !== null && cmp >= 0;
    }
    case 'lt': {
      const cmp = compareOrdered(actual, cond.value);
      return cmp !== null && cmp < 0;
    }
    case 'lte': {
      const cmp = compareOrdered(actual, cond.value);
      return cmp !== null && cmp <= 0;
    }
    case 'contains': {
      if (actual === null || actual === undefined) {
        return false;
      }
      return String(actual).toLowerCase().includes(String(cond.value ?? '').toLowerCase());
    }
    case 'starts_with': {
      if (actual === null || actual === undefined) {
        return false;
      }
      return String(actual).toLowerCase().startsWith(String(cond.value ?? '').toLowerCase());
    }
    case 'ends_with': {
      if (actual === null || actual === undefined) {
        return false;
      }
      return String(actual).toLowerCase().endsWith(String(cond.value ?? '').toLowerCase());
    }
    case 'in': {
      if (!Array.isArray(cond.value) || cond.value.length === 0) {
        return false;
      }
      return cond.value.some((item) => valuesEqual(actual, item));
    }
    case 'not_in': {
      if (!Array.isArray(cond.value) || cond.value.length === 0) {
        return true;
      }
      return !cond.value.some((item) => valuesEqual(actual, item));
    }
    case 'is_null': {
      return actual === null || actual === undefined;
    }
    case 'is_not_null': {
      return actual !== null && actual !== undefined;
    }
  }
}

export function matchesAllFilters(
  row: Record<string, unknown> | null,
  filters: FilterCondition[],
): boolean {
  if (filters.length === 0) {
    return row !== null;
  }
  return filters.every((cond) => matchesFilterCondition(row, cond));
}

export function matchesEventSubscription(
  sub: Pick<
    EventSubscription,
    'table' | 'operations' | 'filters' | 'changedFields' | 'matchTarget' | 'expiresAt'
  >,
  event: DbEventRecord,
  now: Date = new Date(),
): boolean {
  if (sub.expiresAt) {
    const expiresMs = Date.parse(sub.expiresAt);
    if (!Number.isNaN(expiresMs) && expiresMs <= now.getTime()) {
      return false;
    }
  }

  if (sub.table !== '*' && sub.table !== event.table) {
    return false;
  }

  if (sub.operations.length > 0 && !sub.operations.includes(event.operation)) {
    return false;
  }

  if (
    event.operation === 'update' &&
    sub.changedFields &&
    sub.changedFields.length > 0
  ) {
    const hasChanged = sub.changedFields.some((field) =>
      event.changedFields.includes(field),
    );
    if (!hasChanged) {
      return false;
    }
  }

  if (sub.filters.length === 0) {
    return true;
  }

  switch (event.operation) {
    case 'create':
      return matchesAllFilters(event.after, sub.filters);
    case 'delete':
      return matchesAllFilters(event.before, sub.filters);
    case 'update': {
      if (sub.matchTarget === 'after') {
        return matchesAllFilters(event.after, sub.filters);
      }
      if (sub.matchTarget === 'before') {
        return matchesAllFilters(event.before, sub.filters);
      }
      return (
        matchesAllFilters(event.after, sub.filters) ||
        matchesAllFilters(event.before, sub.filters)
      );
    }
  }
}

export function operationToEventName(operation: DbEventRecord['operation']): string {
  switch (operation) {
    case 'create':
      return 'sqlite.record.created';
    case 'update':
      return 'sqlite.record.updated';
    case 'delete':
      return 'sqlite.record.deleted';
  }
}

export function toEventOccurrence(event: DbEventRecord): EventOccurrence {
  return {
    ...(event.volatile?{volatile:true as const}:{}),
    eventId: event.eventId,
    name: operationToEventName(event.operation),
    timestamp: event.timestamp,
    data: {
      table: event.table,
      operation: event.operation,
      rowId: event.rowId,
      before: event.before,
      after: event.after,
      changedFields: event.changedFields,
    },
    cursor: encodeCursor(event.seq),
  };
}
