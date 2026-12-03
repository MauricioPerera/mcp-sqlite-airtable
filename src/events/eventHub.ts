import { randomUUID } from 'node:crypto';
import {
  InMemoryServerEventBus,
  type McpServer,
  type ServerNotifier,
} from '@modelcontextprotocol/server';
import type {
  CrudOperation,
  DbEventRecord,
  EventOccurrence,
  EventSubscription,
  FilterCondition,
  MatchTarget,
} from '../types.js';
import { matchesEventSubscription, toEventOccurrence } from './filterEngine.js';
import { BoundedWebhookQueue, deliverWebhook } from './webhookDispatcher.js';

export interface StreamFilter {
  table: string;
  operations: CrudOperation[];
  filters: FilterCondition[];
  changedFields?: string[];
  matchTarget: MatchTarget;
}

interface StreamListener {
  id: string;
  filter: StreamFilter;
  callback: (occurrence: EventOccurrence) => void;
}

export interface EventHubOptions {
  onError?: (error: Error) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
  allowPrivateWebhooks?: boolean;
  maxWebhookConcurrency?: number;
}

const MAX_STREAM_LISTENERS = 200;

export class TooManyStreamListenersError extends Error {
  constructor(maxListeners = MAX_STREAM_LISTENERS) {
    super(`Límite máximo de listeners SSE alcanzado (${maxListeners}).`);
    this.name = 'TooManyStreamListenersError';
  }
}

export class EventHub {
  public readonly bus: InMemoryServerEventBus;
  public readonly allowPrivateWebhooks: boolean;
  private readonly liveServers = new Map<McpServer, ((uri: string) => boolean) | undefined>();
  private readonly externalNotifiers = new Set<ServerNotifier>();
  private readonly streamListeners = new Map<string, StreamListener>();
  private readonly webhookQueue: BoundedWebhookQueue;
  private readonly onError?: (error: Error) => void;
  private readonly waitUntil?: (promise: Promise<unknown>) => void;

  constructor(options?: ((error: Error) => void) | EventHubOptions) {
    if (typeof options === 'function') {
      this.onError = options;
      this.allowPrivateWebhooks = false;
      this.webhookQueue = new BoundedWebhookQueue(4);
    } else if (options) {
      this.onError = options.onError;
      this.waitUntil = options.waitUntil;
      this.allowPrivateWebhooks = options.allowPrivateWebhooks ?? false;
      this.webhookQueue = new BoundedWebhookQueue(
        options.maxWebhookConcurrency ?? 4,
      );
    } else {
      this.allowPrivateWebhooks = false;
      this.webhookQueue = new BoundedWebhookQueue(4);
    }
    this.bus = new InMemoryServerEventBus((error) => {
      this.onError?.(error);
    });
  }

  enqueueWebhookTask<T>(task: () => Promise<T>): Promise<T> {
    const queued = this.webhookQueue.enqueue(task);
    this.waitUntil?.(queued.catch(() => {}));
    return queued;
  }

  attachLiveServer(
    server: McpServer,
    shouldDeliver?: (uri: string) => boolean,
  ): () => void {
    this.liveServers.set(server, shouldDeliver);
    return () => {
      this.liveServers.delete(server);
    };
  }

  addNotifier(notifier: ServerNotifier): () => void {
    this.externalNotifiers.add(notifier);
    return () => {
      this.externalNotifiers.delete(notifier);
    };
  }

  addStreamListener(
    filter: StreamFilter,
    callback: (occurrence: EventOccurrence) => void,
  ): () => void {
    if (this.streamListeners.size >= MAX_STREAM_LISTENERS) {
      throw new TooManyStreamListenersError(MAX_STREAM_LISTENERS);
    }
    const id = randomUUID();
    this.streamListeners.set(id, { id, filter, callback });
    return () => {
      this.streamListeners.delete(id);
    };
  }

  notifyResourcesListChanged(): void {
    this.bus.publish({ kind: 'resources_list_changed' });
    for (const notifier of this.externalNotifiers) {
      try {
        notifier.resourcesChanged();
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
    for (const server of this.liveServers.keys()) {
      if (server.isConnected()) {
        try {
          server.sendResourceListChanged();
        } catch (err) {
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }

  notifyResourceUpdated(uri: string): void {
    this.bus.publish({ kind: 'resource_updated', uri });
    for (const notifier of this.externalNotifiers) {
      try {
        notifier.resourceUpdated(uri);
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
    for (const [server, shouldDeliver] of this.liveServers.entries()) {
      if (shouldDeliver && !shouldDeliver(uri)) {
        continue;
      }
      if (server.isConnected()) {
        server.server.sendResourceUpdated({ uri }).catch((err) => {
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
        });
      }
    }
  }

  publishDbEvent(
    event: DbEventRecord,
    subscriptions: EventSubscription[],
    extraResourceUris: string[] = [],
  ): void {
    const occurrence = toEventOccurrence(event);
    const uris = new Set<string>([
      'sqlite://events/feed',
      `sqlite://tables/${event.table}`,
      `sqlite://tables/${event.table}/rows/${encodeURIComponent(event.rowId)}`,
      ...extraResourceUris,
    ]);

    for (const sub of subscriptions) {
      if (matchesEventSubscription(sub, event)) {
        uris.add(sub.resourceUri);
        if (sub.webhookUrl) {
          void this.enqueueWebhookTask(() =>
            deliverWebhook(sub, occurrence, {
              allowPrivate: this.allowPrivateWebhooks,
              onError: this.onError,
            }),
          );
        }
      }
    }

    for (const uri of uris) {
      this.notifyResourceUpdated(uri);
    }

    for (const listener of this.streamListeners.values()) {
      if (matchesEventSubscription(listener.filter, event)) {
        try {
          listener.callback(occurrence);
        } catch (err) {
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }
}
