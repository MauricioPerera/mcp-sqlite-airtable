import { describe, expect, it } from 'vitest';
import {
  matchesAllFilters,
  matchesEventSubscription,
  matchesFilterCondition,
  toEventOccurrence,
} from '../src/events/filterEngine.js';
import type { DbEventRecord } from '../src/types.js';

describe('filterEngine', () => {
  it('evaluates all 13 filter operators accurately', () => {
    const row = {
      id: 10,
      status: 'paid',
      amount: 150.5,
      customer: 'Acme Corp',
      notes: null,
      tag: 'vip',
    };

    expect(matchesFilterCondition(row, { column: 'status', operator: 'eq', value: 'paid' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'status', operator: 'neq', value: 'pending' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'amount', operator: 'gt', value: 150 })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'amount', operator: 'gte', value: 150.5 })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'amount', operator: 'lt', value: 200 })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'amount', operator: 'lte', value: 150.5 })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'customer', operator: 'contains', value: 'acme' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'customer', operator: 'starts_with', value: 'acme' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'customer', operator: 'ends_with', value: 'corp' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'tag', operator: 'in', value: ['vip', 'gold'] })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'tag', operator: 'not_in', value: ['free', 'trial'] })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'notes', operator: 'is_null' })).toBe(true);
    expect(matchesFilterCondition(row, { column: 'status', operator: 'is_not_null' })).toBe(true);

    expect(matchesAllFilters(row, [
      { column: 'status', operator: 'eq', value: 'paid' },
      { column: 'amount', operator: 'lt', value: 100 },
    ])).toBe(false);
  });

  it('matches update events by changedFields and matchTarget (before/after/any)', () => {
    const updateEvent: DbEventRecord = {
      seq: 5,
      eventId: 'evt_5',
      table: 'orders',
      operation: 'update',
      rowId: '42',
      before: { id: 42, status: 'pending', amount: 120 },
      after: { id: 42, status: 'paid', amount: 120 },
      changedFields: ['status'],
      timestamp: '2026-12-01T21:00:00.000Z',
    };

    // Match after status=paid + changedFields=['status']
    expect(
      matchesEventSubscription(
        {
          table: 'orders',
          operations: ['update'],
          filters: [{ column: 'status', operator: 'eq', value: 'paid' }],
          changedFields: ['status'],
          matchTarget: 'after',
        },
        updateEvent,
      ),
    ).toBe(true);

    // Fails when changedFields requires 'amount' which did not change
    expect(
      matchesEventSubscription(
        {
          table: 'orders',
          operations: ['update'],
          filters: [{ column: 'status', operator: 'eq', value: 'paid' }],
          changedFields: ['amount'],
          matchTarget: 'after',
        },
        updateEvent,
      ),
    ).toBe(false);

    // Fails when matchTarget is 'before' and filter checks status=paid
    expect(
      matchesEventSubscription(
        {
          table: 'orders',
          operations: ['update'],
          filters: [{ column: 'status', operator: 'eq', value: 'paid' }],
          matchTarget: 'before',
        },
        updateEvent,
      ),
    ).toBe(false);

    // Succeeds with matchTarget 'any' if either before or after matches
    expect(
      matchesEventSubscription(
        {
          table: 'orders',
          operations: ['update'],
          filters: [{ column: 'status', operator: 'eq', value: 'pending' }],
          matchTarget: 'any',
        },
        updateEvent,
      ),
    ).toBe(true);
  });

  it('rejects expired subscriptions and supports wildcard table "*"', () => {
    const createEvent: DbEventRecord = {
      seq: 1,
      eventId: 'evt_1',
      table: 'users',
      operation: 'create',
      rowId: '1',
      before: null,
      after: { id: 1, role: 'admin' },
      changedFields: ['role'],
      timestamp: '2026-12-01T21:00:00.000Z',
    };

    expect(
      matchesEventSubscription(
        {
          table: '*',
          operations: ['create'],
          filters: [{ column: 'role', operator: 'eq', value: 'admin' }],
          matchTarget: 'any',
          expiresAt: '2026-12-01T20:00:00.000Z',
        },
        createEvent,
        new Date('2026-12-01T21:00:00.000Z'),
      ),
    ).toBe(false);

    const occ = toEventOccurrence(createEvent);
    expect(occ.name).toBe('sqlite.record.created');
    expect(occ.data.after).toEqual({ id: 1, role: 'admin' });
    expect(occ.cursor.length).toBeGreaterThan(0);
  });
});
