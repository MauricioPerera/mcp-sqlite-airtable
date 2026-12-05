import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  type CrudOperation,
  type EventOccurrence,
  CrudOperationSchema,
  FilterConditionSchema,
  MatchTargetSchema,
  decodeCursor,
  encodeCursor,
} from '../types.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import { validateIdentifier } from '../db/sqlSafety.js';
import type { EventHub } from '../events/eventHub.js';
import {
  isStandardWebhookSecret,
  validateWebhookUrl,
  verifyStandardWebhookCallback,
} from '../events/webhookDispatcher.js';
import {
  assertPermission,
  canReadPhysicalTable,
  hasUnrestrictedTableScope,
  ROOT_ADMIN_PRINCIPAL,
  type AuthPrincipal,
} from '../auth/authTypes.js';

export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events';

const EventNameSchema = z.enum([
  'sqlite.record.created',
  'sqlite.record.updated',
  'sqlite.record.deleted',
  'sqlite.record.changed',
]);

const EventArgumentsSchema = z
  .object({
    baseId: z.string().min(1).optional(),
    table: z.string().min(1).default('*'),
    operations: z.array(CrudOperationSchema).optional(),
    filters: z.array(FilterConditionSchema).optional(),
    changedFields: z.array(z.string().min(1)).optional(),
    matchTarget: MatchTargetSchema.optional(),
  })
  .default({ table: '*' });

const EventsListParamsSchema = z.object({}).passthrough();

const EventsPollParamsSchema = z.object({
  name: EventNameSchema.default('sqlite.record.changed'),
  arguments: EventArgumentsSchema.optional(),
  subscriptionId: z.string().min(1).optional(),
  cursor: z.string().nullish(),
  maxEvents: z.number().int().min(1).max(500).optional(),
  ack: z.boolean().optional(),
});

const EventsSubscribeParamsSchema = z.object({
  name: EventNameSchema.default('sqlite.record.changed'),
  subscriptionName: z.string().optional(),
  arguments: EventArgumentsSchema.optional(),
  delivery: z
    .discriminatedUnion('mode', [
      z.object({
        mode: z.literal('webhook'),
        url: z.url(),
        secret: z.string().min(1).optional(),
      }),
      z.object({
        mode: z.literal('resource'),
      }),
    ])
    .optional(),
  cursor: z.string().nullish(),
  ttlMs: z.number().int().positive().max(30 * 24 * 60 * 60 * 1000).nullish(),
});

const EventsUnsubscribeParamsSchema = z.union([
  z.object({
    id: z.string().min(1),
  }),
  z.object({
    name: EventNameSchema.default('sqlite.record.changed'),
    arguments: EventArgumentsSchema.optional(),
    delivery: z.object({
      mode: z.literal('webhook'),
      url: z.url(),
    }),
  }),
]);

const EventsStreamParamsSchema = z.object({
  name: EventNameSchema.default('sqlite.record.changed'),
  arguments: EventArgumentsSchema.optional(),
  cursor: z.string().nullish(),
  heartbeatMs: z.number().int().min(0).max(60000).optional(),
});

const EVENT_INPUT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    baseId: {
      type: 'string',
      description: 'Optional Airtable Base ID (e.g. "htmx_demo"). Omit for default base or raw SQLite tables.',
    },
    table: {
      type: 'string',
      description: 'Table slug/name to watch, or "*" for all tables.',
      default: '*',
    },
    operations: {
      type: 'array',
      items: { type: 'string', enum: ['create', 'update', 'delete'] },
    },
    filters: {
      type: 'array',
      description: 'Row-level filter conditions evaluated against affected records.',
      items: {
        type: 'object',
        properties: {
          column: { type: 'string' },
          operator: {
            type: 'string',
            enum: [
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
            ],
          },
          value: {},
        },
        required: ['column', 'operator'],
      },
    },
    changedFields: {
      type: 'array',
      items: { type: 'string' },
      description: 'For updates, trigger only when at least one listed column changed.',
    },
    matchTarget: {
      type: 'string',
      enum: ['after', 'before', 'any'],
      default: 'any',
    },
  },
};

const EVENT_PAYLOAD_JSON_SCHEMA = {
  type: 'object',
  properties: {
    table: { type: 'string' },
    operation: { type: 'string', enum: ['create', 'update', 'delete'] },
    rowId: { type: 'string' },
    before: { type: ['object', 'null'] },
    after: { type: ['object', 'null'] },
    changedFields: { type: 'array', items: { type: 'string' } },
  },
  required: ['table', 'operation', 'rowId', 'before', 'after', 'changedFields'],
};

const EVENT_CATALOG = [
  {
    name: 'sqlite.record.created',
    description: 'Emitted when a new row is inserted into a watched SQLite table.',
    delivery: ['webhook'],
    inputSchema: EVENT_INPUT_JSON_SCHEMA,
    payloadSchema: EVENT_PAYLOAD_JSON_SCHEMA,
    supportedModes: ['poll', 'push', 'webhook'],
  },
  {
    name: 'sqlite.record.updated',
    description:
      'Emitted when a row is updated in a watched SQLite table, with before/after snapshots and changedFields.',
    delivery: ['webhook'],
    inputSchema: EVENT_INPUT_JSON_SCHEMA,
    payloadSchema: EVENT_PAYLOAD_JSON_SCHEMA,
    supportedModes: ['poll', 'push', 'webhook'],
  },
  {
    name: 'sqlite.record.deleted',
    description: 'Emitted when a row is deleted from a watched SQLite table.',
    delivery: ['webhook'],
    inputSchema: EVENT_INPUT_JSON_SCHEMA,
    payloadSchema: EVENT_PAYLOAD_JSON_SCHEMA,
    supportedModes: ['poll', 'push', 'webhook'],
  },
  {
    name: 'sqlite.record.changed',
    description:
      'Emitted on any combination of create, update, or delete operations matching table and column filters.',
    delivery: ['webhook'],
    inputSchema: EVENT_INPUT_JSON_SCHEMA,
    payloadSchema: EVENT_PAYLOAD_JSON_SCHEMA,
    supportedModes: ['poll', 'push', 'webhook'],
  },
];

function resolvePhysicalEventTable(args?: { baseId?: string; table?: string }): string {
  const table = args?.table?.trim() || '*';
  if (table === '*') return '*';
  const baseId = args?.baseId?.trim();
  if (baseId && baseId !== 'default' && !table.includes('__')) {
    return validateIdentifier(`${validateIdentifier(baseId)}__${validateIdentifier(table)}`);
  }
  return validateIdentifier(table);
}

function deterministicWebhookSubscriptionId(
  principalId: string,
  webhookUrl: string,
  eventName: string,
  physicalTable: string,
  operations: CrudOperation[],
  filters: unknown[],
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([principalId, webhookUrl, eventName, physicalTable, operations, filters]))
    .digest('hex')
    .slice(0, 32);
  return `sub_${digest}`;
}

function resolveOperations(
  eventName: string,
  explicitOps?: CrudOperation[],
): CrudOperation[] {
  if (explicitOps && explicitOps.length > 0) {
    return explicitOps;
  }
  switch (eventName) {
    case 'sqlite.record.created':
      return ['create'];
    case 'sqlite.record.updated':
      return ['update'];
    case 'sqlite.record.deleted':
      return ['delete'];
    default:
      return ['create', 'update', 'delete'];
  }
}

export function attachEventsExtension(
  mcp: McpServer,
  store: SqliteStoreCore,
  hub: EventHub,
  getPrincipal: () => AuthPrincipal = () => ROOT_ADMIN_PRINCIPAL,
): void {
  const server = mcp.server;

  server.registerCapabilities({
    events: {},
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        listChanged: false,
      },
    },
  } as Parameters<typeof server.registerCapabilities>[0]);

  server.setRequestHandler(
    'events/list',
    { params: EventsListParamsSchema },
    async () => {
      assertPermission(getPrincipal(), 'events');
      return {
        resultType: 'complete',
        eventTypes: EVENT_CATALOG,
        events: EVENT_CATALOG,
      };
    },
  );

  server.setRequestHandler(
    'events/poll',
    { params: EventsPollParamsSchema },
    async (params) => {
      const p = getPrincipal();
      const args = params.arguments ?? { table: '*' };
      const targetTable = resolvePhysicalEventTable(args);
      if (params.subscriptionId) {
        const sub = store.getSubscription(params.subscriptionId);
        if (sub && sub.table !== '*') {
          assertPermission(p, 'events', { physicalTable: sub.table });
          assertPermission(p, 'read', { physicalTable: sub.table });
        } else {
          assertPermission(p, 'events');
        }
      } else if (targetTable !== '*') {
        assertPermission(p, 'events', { physicalTable: targetTable });
        assertPermission(p, 'read', { physicalTable: targetTable });
      } else {
        assertPermission(p, 'events');
      }

      const operations = resolveOperations(params.name, args.operations);
      const polled = store.pollEvents({
        subscriptionId: params.subscriptionId,
        table: targetTable,
        operations,
        filters: args.filters,
        changedFields: args.changedFields,
        matchTarget: args.matchTarget,
        cursor: params.cursor ?? undefined,
        limit: params.maxEvents,
        ack: params.ack,
      });

      const visibleOccurrences = polled.occurrences.filter((occ) =>
        canReadPhysicalTable(p, occ.data.table),
      );
      const safeCursor =
        visibleOccurrences.length > 0
          ? visibleOccurrences[visibleOccurrences.length - 1].cursor
          : (params.cursor ?? encodeCursor(0));

      return {
        resultType: 'complete',
        events: visibleOccurrences,
        cursor: safeCursor,
        truncated: polled.truncated,
        hasMore: polled.hasMore,
        nextPollMs: 1000,
      };
    },
  );

  server.setRequestHandler(
    'events/subscribe',
    { params: EventsSubscribeParamsSchema },
    async (params) => {
      const p = getPrincipal();
      const args = params.arguments ?? { table: '*' };
      const targetTable = resolvePhysicalEventTable(args);
      if (targetTable !== '*') {
        assertPermission(p, 'events', { physicalTable: targetTable });
        assertPermission(p, 'read', { physicalTable: targetTable });
      } else {
        assertPermission(p, 'events');
        if (!hasUnrestrictedTableScope(p, ['events', 'read'])) {
          throw new Error(
            'Permiso denegado: solo un usuario con alcance global sobre todas las bases/tablas puede suscribirse con table="*". Especifica una tabla concreta.',
          );
        }
      }

      const operations = resolveOperations(params.name, args.operations);
      const webhookUrl =
        params.delivery?.mode === 'webhook'
          ? validateWebhookUrl(params.delivery.url, {
              allowPrivate: hub.allowPrivateWebhooks,
            }).toString()
          : undefined;
      const webhookSecret =
        params.delivery?.mode === 'webhook' ? params.delivery.secret : undefined;

      if (webhookSecret && webhookSecret.startsWith('whsec_') && !isStandardWebhookSecret(webhookSecret)) {
        throw new Error('Secreto de webhook inválido (formato whsec_ incorrecto).');
      }

      const useStandardWebhookChallenge = Boolean(
        webhookUrl && webhookSecret && isStandardWebhookSecret(webhookSecret),
      );
      const deterministicId = useStandardWebhookChallenge
        ? deterministicWebhookSubscriptionId(
            p.id,
            webhookUrl!,
            params.name,
            targetTable,
            operations,
            args.filters ?? [],
          )
        : undefined;

      if (useStandardWebhookChallenge && deterministicId && webhookUrl && webhookSecret) {
        await verifyStandardWebhookCallback({
          subscriptionId: deterministicId,
          url: webhookUrl,
          secret: webhookSecret,
          allowPrivate: hub.allowPrivateWebhooks,
        });
      }

      const ttlMs =
        params.ttlMs !== undefined && params.ttlMs !== null
          ? params.ttlMs
          : useStandardWebhookChallenge
            ? 24 * 60 * 60 * 1000
            : undefined;

      const sub = store.createSubscription({
        id: deterministicId,
        name: params.subscriptionName,
        table: targetTable,
        operations,
        filters: args.filters,
        changedFields: args.changedFields,
        matchTarget: args.matchTarget,
        webhookUrl,
        webhookSecret,
        ttlMs,
      });

      hub.notifyResourcesListChanged();

      return {
        resultType: 'complete',
        id: sub.id,
        resourceUri: sub.resourceUri,
        ...(sub.expiresAt ? { refreshBefore: sub.expiresAt } : {}),
        cursor: params.cursor ?? encodeCursor(sub.lastSeq),
        truncated: false,
      };
    },
  );

  server.setRequestHandler(
    'events/unsubscribe',
    { params: EventsUnsubscribeParamsSchema },
    async (params) => {
      const p = getPrincipal();
      let subId: string;
      if ('id' in params) {
        subId = params.id;
      } else {
        const args = params.arguments ?? { table: '*' };
        const targetTable = resolvePhysicalEventTable(args);
        const operations = resolveOperations(params.name, args.operations);
        const normalizedUrl = validateWebhookUrl(params.delivery.url, {
          allowPrivate: hub.allowPrivateWebhooks,
        }).toString();
        subId = deterministicWebhookSubscriptionId(
          p.id,
          normalizedUrl,
          params.name,
          targetTable,
          operations,
          args.filters ?? [],
        );
      }

      const sub = store.getSubscription(subId);
      if (sub && sub.table !== '*') {
        assertPermission(p, 'events', { physicalTable: sub.table });
      } else {
        assertPermission(p, 'events');
      }
      const unsubscribed = store.deleteSubscription(subId);
      if (unsubscribed) {
        hub.notifyResourcesListChanged();
      }
      return {
        resultType: 'complete',
        unsubscribed,
      };
    },
  );

  server.setRequestHandler(
    'events/stream',
    { params: EventsStreamParamsSchema },
    async (params, ctx) => {
      const p = getPrincipal();
      const args = params.arguments ?? { table: '*' };
      const targetTable = resolvePhysicalEventTable(args);
      if (targetTable !== '*') {
        assertPermission(p, 'events', { physicalTable: targetTable });
        assertPermission(p, 'read', { physicalTable: targetTable });
      } else {
        assertPermission(p, 'events');
      }
      const operations = resolveOperations(params.name, args.operations);
      const subscriptionId = String(ctx.mcpReq.id);

      const sendStreamNotification = async (
        method: string,
        notifParams: Record<string, unknown>,
      ) => {
        await ctx.mcpReq.notify({
          method,
          params: {
            ...notifParams,
            _meta: {
              'io.modelcontextprotocol/subscriptionId': subscriptionId,
            },
          },
        });
      };

      // Register the live listener BEFORE snapshotting latestSeq or polling backlog
      // so concurrent mutations during async yields are never missed.
      let replaying = true;
      const pendingLive: EventOccurrence[] = [];
      let lastQueuedSeq = params.cursor ? decodeCursor(params.cursor) : store.getLatestSeq();
      let lastDeliveredSeq = lastQueuedSeq;
      let latestCursor = params.cursor ?? encodeCursor(lastDeliveredSeq);

      let queuedCount = 0;
      const MAX_QUEUED_STREAM_FRAMES = 200;
      let sendChain: Promise<void> = Promise.resolve();
      let abortStream!: () => void;
      let overflowed = false;
      let backlogHitLimit = false;
      let pendingOverflowed = false;

      const enqueueLiveSend = (occurrence: EventOccurrence) => {
        const occSeq = decodeCursor(occurrence.cursor);
        if (occSeq <= lastQueuedSeq) {
          return;
        }
        if (!canReadPhysicalTable(p, occurrence.data.table)) {
          lastQueuedSeq = occSeq;
          lastDeliveredSeq = Math.max(lastDeliveredSeq, occSeq);
          return;
        }
        if (queuedCount >= MAX_QUEUED_STREAM_FRAMES) {
          overflowed = true;
          abortStream?.();
          return;
        }
        lastQueuedSeq = occSeq;
        queuedCount++;
        sendChain = sendChain
          .then(async () => {
            await sendStreamNotification('notifications/events/event', {
              event: occurrence,
            });
            if (occSeq > lastDeliveredSeq) {
              lastDeliveredSeq = occSeq;
              latestCursor = occurrence.cursor;
            }
          })
          .catch(() => {
            // Transport may have closed while delivering; latestCursor stays at last sent event
          })
          .finally(() => {
            queuedCount = Math.max(0, queuedCount - 1);
          });
      };

      const unsubscribe = hub.addStreamListener(
        {
          table: targetTable,
          operations,
          filters: args.filters ?? [],
          changedFields: args.changedFields,
          matchTarget: args.matchTarget ?? 'any',
        },
        (occurrence) => {
          if (replaying) {
            if (pendingLive.length < 5_000) {
              pendingLive.push(occurrence);
            } else {
              pendingOverflowed = true;
            }
            return;
          }
          enqueueLiveSend(occurrence);
        },
      );

      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe();
      };

      try {
        await sendStreamNotification('notifications/events/active', {
          name: params.name,
          cursor: latestCursor,
        });

        if (params.cursor) {
          const MAX_REPLAY_EVENTS = 5_000;
          let replayCursor = params.cursor;
          let replayed = 0;

          while (!ctx.mcpReq.signal.aborted && replayed < MAX_REPLAY_EVENTS) {
            const batchLimit = Math.min(200, MAX_REPLAY_EVENTS - replayed);
            const backlog = store.pollEvents({
              table: targetTable,
              operations,
              filters: args.filters,
              changedFields: args.changedFields,
              matchTarget: args.matchTarget,
              cursor: replayCursor,
              limit: batchLimit,
            });
            for (const occurrence of backlog.occurrences) {
              replayed++;
              const occSeq = decodeCursor(occurrence.cursor);
              if (canReadPhysicalTable(p, occurrence.data.table)) {
                await sendStreamNotification('notifications/events/event', {
                  event: occurrence,
                });
              }
              if (occSeq > lastQueuedSeq) {
                lastQueuedSeq = occSeq;
              }
              if (occSeq > lastDeliveredSeq) {
                lastDeliveredSeq = occSeq;
                latestCursor = occurrence.cursor;
              }
            }
            if (!backlog.hasMore || backlog.occurrences.length === 0) {
              break;
            }
            if (replayed >= MAX_REPLAY_EVENTS) {
              backlogHitLimit = true;
              break;
            }
            replayCursor = backlog.cursor;
          }
        }

        if (backlogHitLimit) {
          pendingLive.length = 0;
          replaying = false;
          return {
            resultType: 'complete',
            cursor: latestCursor,
            truncated: true,
          };
        }

        // Flush any buffered live events captured during active/backlog async yields
        for (const occurrence of pendingLive) {
          if (ctx.mcpReq.signal.aborted) break;
          const occSeq = decodeCursor(occurrence.cursor);
          if (occSeq > lastQueuedSeq) {
            if (canReadPhysicalTable(p, occurrence.data.table)) {
              await sendStreamNotification('notifications/events/event', {
                event: occurrence,
              });
            }
            lastQueuedSeq = occSeq;
            if (occSeq > lastDeliveredSeq) {
              lastDeliveredSeq = occSeq;
              latestCursor = occurrence.cursor;
            }
          }
        }
        pendingLive.length = 0;
        replaying = false;

        if (pendingOverflowed) {
          return {
            resultType: 'complete',
            cursor: latestCursor,
            truncated: true,
          };
        }

        if (ctx.mcpReq.signal.aborted) {
          return {
            resultType: 'complete',
            cursor: latestCursor,
          };
        }

        await new Promise<void>((resolve) => {
          const finish = () => {
            cleanup();
            ctx.mcpReq.signal.removeEventListener('abort', finish);
            resolve();
          };
          abortStream = finish;

          const hbMs = params.heartbeatMs ?? 15000;
          if (hbMs > 0) {
            heartbeatTimer = setInterval(() => {
              void sendStreamNotification('notifications/events/heartbeat', {
                cursor: latestCursor,
              }).catch(() => {
                // Ignore heartbeat errors on teardown
              });
            }, hbMs);
          }

          ctx.mcpReq.signal.addEventListener('abort', finish, { once: true });
        });

        await sendChain.catch(() => {});

        return {
          resultType: 'complete',
          cursor: latestCursor,
          ...(overflowed ? { truncated: true } : {}),
        };
      } finally {
        cleanup();
      }
    },
  );
}
