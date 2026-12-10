import {getWebhookOutbox} from '../events/webhookOutbox.js';
import {getChat,CHAT_EVENT} from '../chat/chatManager.js';
import {CHAT_CATALOG} from './chatTools.js';
import { createHash } from 'node:crypto';
import { isVaultReference } from '../vault/vaultClient.js';
import { canPerform } from '../auth/authTypes.js';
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
  'agentbase.chat.message',
]);

const EventArgumentsSchema = z
  .object({
    channelId:z.string().min(1).optional(),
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
        eventTypes: [...EVENT_CATALOG.map(event=>hub.supportsManagedWebhooks?event:{...event,delivery:[],supportedModes:event.supportedModes.filter(mode=>mode!=='webhook')}),...(hub.supportsManagedWebhooks?[CHAT_CATALOG]:[])],
        events: [...EVENT_CATALOG.map(event=>hub.supportsManagedWebhooks?event:{...event,delivery:[],supportedModes:event.supportedModes.filter(mode=>mode!=='webhook')}),...(hub.supportsManagedWebhooks?[CHAT_CATALOG]:[])],
      };
    },
  );

  server.setRequestHandler(
    'events/poll',
    { params: EventsPollParamsSchema },
    async (params) => {
      if(params.name===CHAT_EVENT){if(!hub.supportsManagedWebhooks)throw new Error('Chat requiere Node.');throw new Error('Usa la suscripción webhook nativa del chat; no polling.');}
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
        principal:p,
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
        canReadPhysicalTable(p, occ.data.table) && canPerform(p, 'events', {physicalTable:occ.data.table}),
      );
      // The scan watermark must advance even through pages without visible matches.
      const safeCursor = polled.cursor;

      return {
        resultType: 'complete',
        events: visibleOccurrences.map(event=>store.presentEventOccurrence(event,{principal:p,subscriptionId:params.subscriptionId,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget})),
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
      if(params.name===CHAT_EVENT){if(!hub.supportsManagedWebhooks)throw new Error('Chat requiere Node.');if(!params.arguments?.channelId||params.delivery?.mode!=='webhook')throw new Error('Chat requiere channelId y webhook.');return getChat(store,hub).subscribe(p,{channelId:params.arguments.channelId,url:params.delivery.url,secret:params.delivery.secret??'',ttlMs:params.ttlMs??undefined,cursor:params.cursor});}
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
      if(webhookUrl&&!hub.supportsManagedWebhooks)throw new Error('El runtime Worker admite eventos por stream/recurso; los webhooks requieren Node.');
      const webhookSecret =
        params.delivery?.mode === 'webhook' ? params.delivery.secret : undefined;

      if (isVaultReference(webhookSecret)) throw new Error('Las referencias internas requieren las herramientas dedicadas de vault.');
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
          : useStandardWebhookChallenge && targetTable !== 'agentbase_alerts'
            ? 24 * 60 * 60 * 1000
            : undefined;

      const fresh=store.currentPrincipal(p);
      if(!fresh)throw new Error('La credencial fue revocada durante la verificación.');
      assertPermission(fresh,'events',targetTable==='*'?undefined:{physicalTable:targetTable});
      if(targetTable!=='*')assertPermission(fresh,'read',{physicalTable:targetTable});
      else if(!hasUnrestrictedTableScope(fresh,['events','read']))throw new Error('El alcance global fue revocado.');
      const scope={principal:fresh,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget};
      const replayable=targetTable!=='agentbase_alerts';
      const requestedSeq=replayable&&params.cursor?store.decodeEventCursor(params.cursor,scope):undefined;
      const latestSeq=store.getLatestSeq();
      if(requestedSeq!==undefined&&requestedSeq>latestSeq)throw new Error('Cursor de eventos fuera del histórico disponible.');
      const earliest=store.getDriver().get<{seq:number|null}>('SELECT MIN(seq) seq FROM _mcp_events')?.seq;
      const truncated=requestedSeq!==undefined&&earliest!=null&&requestedSeq<earliest-1;
      const resumeFrom=requestedSeq===undefined?undefined:Math.max(requestedSeq,earliest==null?0:earliest-1);
      const outbox=webhookUrl?getWebhookOutbox(store):undefined;
      if(webhookUrl&&resumeFrom!==undefined&&!outbox)throw new Error('Este runtime no dispone de replay durable para callbacks.');
      const sub=store.withTransaction(()=>{
        const sub = store.createSubscription({
        id: deterministicId,
        ownerId: p.id,
        authorizationId:p.authorizationId,
        name: params.subscriptionName,
        table: targetTable,
        operations,
        filters: args.filters,
        changedFields: args.changedFields,
        matchTarget: args.matchTarget,
        webhookUrl,
        webhookSecret,
        ttlMs,
        startFromSeq:resumeFrom,
      });

        if(outbox&&resumeFrom!==undefined)outbox.replay(sub,resumeFrom,fresh);
        return sub;
      });
      outbox?.configurationChanged();

      hub.notifyResourcesListChanged();

      return {
        resultType: 'complete',
        id: sub.id,
        resourceUri: sub.resourceUri,
        ...(sub.expiresAt ? { refreshBefore: sub.expiresAt } : {}),
        cursor: replayable?store.encodeEventCursor(resumeFrom??sub.lastSeq,scope):null,
        truncated,
      };
    },
  );

  server.setRequestHandler(
    'events/unsubscribe',
    { params: EventsUnsubscribeParamsSchema },
    async (params) => {
      const p = getPrincipal();
      if('id' in params&&params.id.startsWith('chat_sub_')){if(!hub.supportsManagedWebhooks)throw new Error('Chat requiere Node.');return getChat(store,hub).unsubscribe(p,params.id);}
      if('name' in params&&params.name===CHAT_EVENT)throw new Error('Desuscribe chat mediante su id.');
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
      if(sub?.ownerId&&sub.ownerId!==p.id&&!p.isRootAdmin)throw new Error('La suscripción pertenece a otra identidad.');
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
      if(params.name===CHAT_EVENT)throw new Error('Usa la suscripción webhook nativa del chat; no polling.');
      const p = getPrincipal();
      const canReceive = (table:string) => {
        const current=store.currentPrincipal(p);
        return !!current && store.isPrincipalScopeCurrent(p) && canPerform(current,'read',{physicalTable:table}) && canPerform(current,'events',{physicalTable:table});
      };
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
        const current=store.currentPrincipal(p);
        if (!current || !store.isPrincipalScopeCurrent(p) || !canPerform(current,'events',targetTable==='*'?undefined:{physicalTable:targetTable})) {
          abortStream?.(); throw new Error('Credencial revocada o permiso de eventos retirado.');
        }
        const event=notifParams.event as EventOccurrence|undefined;
        if(event && !canReceive(event.data.table)) return;
        await ctx.mcpReq.notify({
          method,
          params: {
            ...notifParams,
            ...(event?{event:store.presentEventOccurrence(event,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget})}:{}),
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
      let lastQueuedSeq = params.cursor ? store.decodeEventCursor(params.cursor,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget}) : store.getLatestSeq();
      let lastDeliveredSeq = lastQueuedSeq;
      let latestCursor = params.cursor ?? store.encodeEventCursor(lastDeliveredSeq,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget});

      let queuedCount = 0,queuedBytes=0,pendingBytes=0;
      const MAX_STREAM_BYTES=8*1024*1024;
      const MAX_QUEUED_STREAM_FRAMES = 200;
      let sendChain: Promise<void> = Promise.resolve();
      let abortStream!: () => void;
      let overflowed = false;
      let backlogHitLimit = false;
      let pendingOverflowed = false;
      let authorizationLost=false;

      const enqueueLiveSend = (occurrence: EventOccurrence) => {
        if(!store.isPrincipalScopeCurrent(p)){authorizationLost=true;abortStream?.();return;}
        const volatile=!!occurrence.volatile;
        const size=Buffer.byteLength(JSON.stringify(occurrence));
        const occSeq = volatile?lastQueuedSeq:decodeCursor(occurrence.cursor);
        if (!volatile && occSeq <= lastQueuedSeq) {
          return;
        }
        if (!canReceive(occurrence.data.table)) {
          lastQueuedSeq = occSeq;
          lastDeliveredSeq = Math.max(lastDeliveredSeq, occSeq);
          return;
        }
        if (queuedCount >= MAX_QUEUED_STREAM_FRAMES || queuedBytes+size>MAX_STREAM_BYTES) {
          overflowed = true;
          abortStream?.();
          return;
        }
        if(!volatile)lastQueuedSeq = occSeq;
        queuedCount++;queuedBytes+=size;
        sendChain = sendChain
          .then(async () => {
            await sendStreamNotification(volatile?'notifications/events/alert':'notifications/events/event', {
              event: occurrence,
            });
            if (!volatile && occSeq > lastDeliveredSeq) {
              lastDeliveredSeq = occSeq;
              latestCursor = store.presentEventOccurrence(occurrence,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget}).cursor;
            }
          })
          .catch(() => {
            // Transport may have closed while delivering; latestCursor stays at last sent event
          })
          .finally(() => {
            queuedCount = Math.max(0, queuedCount - 1);queuedBytes=Math.max(0,queuedBytes-size);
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
          if(!store.isPrincipalScopeCurrent(p)){authorizationLost=true;abortStream?.();return;}
          if (replaying) {
            const size=Buffer.byteLength(JSON.stringify(occurrence));
            if (pendingLive.length < 5_000 && pendingBytes+size<=MAX_STREAM_BYTES) {
              pendingLive.push(occurrence);pendingBytes+=size;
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

          let replayBatches=0;
          while (!ctx.mcpReq.signal.aborted && replayed < MAX_REPLAY_EVENTS && replayBatches++<10) {
            const batchLimit = Math.min(200, MAX_REPLAY_EVENTS - replayed);
            const backlog = store.pollEvents({
              principal:store.currentPrincipal(p)??p,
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
              if (canReceive(occurrence.data.table)) {
                await sendStreamNotification('notifications/events/event', {
                  event: occurrence,
                });
              }
              if (occSeq > lastQueuedSeq) {
                lastQueuedSeq = occSeq;
              }
              if (occSeq > lastDeliveredSeq) {
                lastDeliveredSeq = occSeq;
                latestCursor = store.presentEventOccurrence(occurrence,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget}).cursor;
              }
            }
            latestCursor=backlog.cursor;
            lastDeliveredSeq=store.decodeEventCursor(backlog.cursor,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget});
            lastQueuedSeq=Math.max(lastQueuedSeq,lastDeliveredSeq);
            if (!backlog.hasMore || backlog.cursor === replayCursor) {
              break;
            }
            if (replayed >= MAX_REPLAY_EVENTS || replayBatches>=10) {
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
            if (canReceive(occurrence.data.table)) {
              await sendStreamNotification('notifications/events/event', {
                event: occurrence,
              });
            }
            lastQueuedSeq = occSeq;
            if (occSeq > lastDeliveredSeq) {
              lastDeliveredSeq = occSeq;
              latestCursor = store.presentEventOccurrence(occurrence,{principal:p,table:targetTable,operations,filters:args.filters,changedFields:args.changedFields,matchTarget:args.matchTarget}).cursor;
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

        if(authorizationLost||!store.isPrincipalScopeCurrent(p))return {resultType:'complete',cursor:latestCursor};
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
