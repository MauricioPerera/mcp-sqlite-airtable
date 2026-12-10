import { EventEmitter } from 'node:events';
import {
  Client,
  StreamableHTTPClientTransport,
  type McpSubscription,
} from '@modelcontextprotocol/client';
import {
  type CrudOperation,
  type DbEventRecord,
  type EventOccurrence,
  type FilterCondition,
  FilterOperatorSchema,
  type MatchTarget,
} from '../types.js';
import { toEventOccurrence } from '../events/filterEngine.js';

export type EventClientMode = 'stream' | 'listen';

export interface EventLogClientOptions {
  url: string;
  mode?: EventClientMode;
  table?: string;
  operations?: CrudOperation[];
  filters?: FilterCondition[];
  changedFields?: string[];
  matchTarget?: MatchTarget;
  cursor?: string;
  reconnect?: boolean;
  clientName?: string;
  token?: string;
  workspaceId?: string;
  headers?: Record<string, string>;
  maxBufferBytes?: number;
}

function parseScalarValue(raw: string): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw !== '' && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  return raw;
}

export function parseFilterArg(raw: string): FilterCondition {
  const firstColon = raw.indexOf(':');
  if (firstColon <= 0) {
    throw new Error(
      `Filtro inválido "${raw}". Usa el formato "columna:operador:valor" o "columna:is_null".`,
    );
  }

  const column = raw.slice(0, firstColon).trim();
  const restAfterCol = raw.slice(firstColon + 1);
  const secondColon = restAfterCol.indexOf(':');

  const rawOp = (secondColon === -1 ? restAfterCol : restAfterCol.slice(0, secondColon)).trim();
  const operator = FilterOperatorSchema.parse(rawOp);

  if (operator === 'is_null' || operator === 'is_not_null') {
    return { column, operator };
  }

  if (secondColon === -1) {
    throw new Error(
      `El operador "${operator}" en "${raw}" requiere un valor ("columna:operador:valor").`,
    );
  }

  const rawValue = restAfterCol.slice(secondColon + 1);

  if (operator === 'in' || operator === 'not_in') {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith('[')) {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) {
        throw new Error(`El valor para "${operator}" debe ser un arreglo JSON válido.`);
      }
      return { column, operator, value: parsed };
    }
    const items =
      trimmed === '' ? [] : trimmed.split(',').map((item) => parseScalarValue(item.trim()));
    return { column, operator, value: items };
  }

  return { column, operator, value: parseScalarValue(rawValue) };
}

function resolveEventName(operations: CrudOperation[]): string {
  if (operations.length === 1) {
    switch (operations[0]) {
      case 'create':
        return 'sqlite.record.created';
      case 'update':
        return 'sqlite.record.updated';
      case 'delete':
        return 'sqlite.record.deleted';
    }
  }
  return 'sqlite.record.changed';
}

export class EventLogClient extends EventEmitter {
  private readonly options: Required<
    Pick<
      EventLogClientOptions,
      | 'url'
      | 'mode'
      | 'table'
      | 'operations'
      | 'filters'
      | 'matchTarget'
      | 'reconnect'
      | 'clientName'
      | 'maxBufferBytes'
    >
  > &
    Pick<EventLogClientOptions, 'changedFields' | 'cursor' | 'token' | 'workspaceId' | 'headers'>;

  private readonly seenEventIds = new Set<string>();
  private running = false;
  private stopping = false;
  private lastCursor?: string;

  // Estado modo 'stream' (SEP-3415) y reconexión compartida
  private streamAbortController?: AbortController;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private cancelReconnect?: () => void;
  private streamLoopPromise?: Promise<void>;

  // Estado modo 'listen' (MCP 2026-07-28 subscriptions/listen)
  private mcpClient?: Client;
  private listenSub?: McpSubscription;
  private subscriptionId?: string;
  private subscriptionUri?: string;
  private listenConnectPromise?: Promise<{
    client: Client;
    listenSub: McpSubscription;
  } | null>;
  private listenLoopPromise?: Promise<void>;
  private cancelListenSleep?: () => void;

  constructor(options: EventLogClientOptions) {
    super();
    this.options = {
      url: options.url,
      mode: options.mode ?? 'stream',
      table: options.table ?? '*',
      operations:
        options.operations && options.operations.length > 0
          ? options.operations
          : ['create', 'update', 'delete'],
      filters: options.filters ?? [],
      changedFields: options.changedFields,
      matchTarget: options.matchTarget ?? 'any',
      cursor: options.cursor,
      reconnect: options.reconnect ?? true,
      clientName: options.clientName ?? 'mcp-sqlite-log-client',
      token: options.token,
      workspaceId: options.workspaceId,
      headers: options.headers,
      maxBufferBytes: Math.max(options.maxBufferBytes ?? 4 * 1024 * 1024, 65_536),
    };
    this.lastCursor = options.cursor;
  }

  private buildRequestHeaders(): Record<string, string> {
    const out: Record<string, string> = { ...(this.options.headers ?? {}) };
    if (this.options.token && !out.authorization && !out.Authorization) {
      out.authorization = `Bearer ${this.options.token}`;
    }
    if (this.options.workspaceId && !out['x-workspace-id'] && !out['X-Workspace-Id']) {
      out['x-workspace-id'] = this.options.workspaceId;
    }
    return out;
  }

  get cursor(): string | undefined {
    return this.lastCursor;
  }

  get isRunning(): boolean {
    return this.running;
  }

  private recordAndEmitOccurrence(occurrence: EventOccurrence): void {
    if (this.seenEventIds.has(occurrence.eventId)) {
      return;
    }
    this.seenEventIds.add(occurrence.eventId);
    if (this.seenEventIds.size > 10_000) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest) this.seenEventIds.delete(oldest);
    }
    this.lastCursor = occurrence.cursor;
    this.emit('event', occurrence);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.stopping = false;
    this.running = true;

    if (this.options.mode === 'listen') {
      await this.startListenMode();
      return;
    }

    await this.startStreamMode();
  }

  async stop(): Promise<void> {
    if (!this.running && this.stopping) {
      return;
    }
    this.stopping = true;
    this.running = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.cancelReconnect) {
      const resolveSleep = this.cancelReconnect;
      this.cancelReconnect = undefined;
      resolveSleep();
    }
    if (this.cancelListenSleep) {
      const resolveListen = this.cancelListenSleep;
      this.cancelListenSleep = undefined;
      resolveListen();
    }

    if (this.streamAbortController) {
      this.streamAbortController.abort();
      this.streamAbortController = undefined;
    }

    if (this.streamLoopPromise) {
      await this.streamLoopPromise.catch(() => {});
      this.streamLoopPromise = undefined;
    }

    if (this.listenConnectPromise) {
      await this.listenConnectPromise.catch(() => {});
      this.listenConnectPromise = undefined;
    }

    clearInterval(this.leaseTimer);this.leaseTimer=undefined;
    const currentSub = this.listenSub;
    if (currentSub) {
      await currentSub.close().catch(() => {});
      this.listenSub = undefined;
    }

    if (this.listenLoopPromise) {
      await this.listenLoopPromise.catch(() => {});
      this.listenLoopPromise = undefined;
    }

    const trailingSub = this.listenSub as McpSubscription | undefined;
    if (trailingSub) {
      await trailingSub.close().catch(() => {});
      this.listenSub = undefined;
    }

    if (this.mcpClient) {
      if (this.subscriptionId) {
        await this.mcpClient
          .callTool({
            name: 'events_unsubscribe',
            arguments: { id: this.subscriptionId },
          })
          .catch(() => {});
        this.subscriptionId = undefined;
      }
      await this.mcpClient.close().catch(() => {});
      this.mcpClient = undefined;
    }

    this.emit('close');
  }

  private waitReconnectDelay(delayMs: number): Promise<void> {
    return new Promise<void>((res) => {
      if (this.stopping) {
        res();
        return;
      }
      this.cancelReconnect = res;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.cancelReconnect = undefined;
        res();
      }, delayMs);
    });
  }

  // =========================================================================
  // Modo 'stream': SEP-3415 events/stream (push SSE directo, cero polling)
  // =========================================================================

  private async startStreamMode(): Promise<void> {
    let settledInitial = false;

    await new Promise<void>((resolve, reject) => {
      const resolveOnce = () => {
        if (!settledInitial) {
          settledInitial = true;
          resolve();
        }
      };
      const rejectOnce = (error: Error) => {
        if (!settledInitial) {
          settledInitial = true;
          this.running = false;
          reject(error);
        }
      };

      const runLoop = async () => {
        let attempt = 0;

        while (!this.stopping) {
          const controller = new AbortController();
          this.streamAbortController = controller;

          try {
            const eventName = resolveEventName(this.options.operations);
            const response = await fetch(this.options.url, {
              method: 'POST',
              headers: {
                ...this.buildRequestHeaders(),
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': 'events/stream',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: `log-stream-${Date.now()}`,
                method: 'events/stream',
                params: {
                  _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientCapabilities': {},
                    'io.modelcontextprotocol/clientInfo': {
                      name: this.options.clientName,
                      version: '1.0.0',
                    },
                  },
                  name: eventName,
                  arguments: {
                    table: this.options.table,
                    operations: this.options.operations,
                    filters: this.options.filters,
                    ...(this.options.changedFields
                      ? { changedFields: this.options.changedFields }
                      : {}),
                    matchTarget: this.options.matchTarget,
                  },
                  ...(this.lastCursor ? { cursor: this.lastCursor } : {}),
                },
              }),
              signal: controller.signal,
            });

            if (!response.ok || !response.body) {
              const errText = await response.text().catch(() => '');
              throw new Error(
                `Error al abrir events/stream (HTTP ${response.status}): ${errText}`,
              );
            }

            const contentType = response.headers.get('content-type') ?? '';
            if (!contentType.includes('text/event-stream')) {
              const bodyText = await response.text().catch(() => '');
              throw new Error(`El servidor no devolvió un stream SSE: ${bodyText}`);
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            try {
              while (!this.stopping) {
                const { value, done } = await reader.read();
                if (done) {
                  break;
                }
                buffer += decoder.decode(value, { stream: true });
                if (buffer.length > this.options.maxBufferBytes) {
                  throw new Error(
                    `El buffer SSE excedió el límite de ${this.options.maxBufferBytes} bytes.`,
                  );
                }
                const frames = buffer.split(/\r?\n\r?\n/);
                buffer = frames.pop() ?? '';

                for (const frame of frames) {
                  const dataLines = frame
                    .split(/\r?\n/)
                    .filter((line) => line.startsWith('data:'))
                    .map((line) => line.slice(5).trim());

                  if (dataLines.length === 0) {
                    continue;
                  }
                  const rawPayload = dataLines.join('\n');
                  if (!rawPayload) {
                    continue;
                  }

                  const msg = JSON.parse(rawPayload) as {
                    result?:{cursor?:unknown;truncated?:boolean};
                    method?: string;
                    params?: Record<string, unknown>;
                    error?: { message?: string };
                  };

                  if (msg.error) {
                    throw new Error(msg.error.message ?? 'Error en stream JSON-RPC');
                  }

                  if(msg.result&&typeof msg.result.cursor==='string')this.lastCursor=msg.result.cursor;
                  if (msg.method === 'notifications/events/active') {
                    attempt = 0;
                    const cursor = msg.params?.cursor;
                    if (typeof cursor === 'string') {
                      this.lastCursor = cursor;
                    }
                    this.emit('active', { cursor: this.lastCursor, mode: 'stream' });
                    resolveOnce();
                  } else if (msg.method === 'notifications/events/event') {
                    const occurrence = msg.params?.event as EventOccurrence | undefined;
                    if (occurrence) {
                      this.recordAndEmitOccurrence(occurrence);
                    }
                  } else if(msg.method==='notifications/events/alert'){
                    const occurrence=msg.params?.event as EventOccurrence|undefined;if(occurrence){this.emit('alert',occurrence);this.emit('event',occurrence);}
                  } else if (msg.method === 'notifications/events/heartbeat') {
                    const cursor = msg.params?.cursor;
                    if (typeof cursor === 'string') {
                      this.lastCursor = cursor;
                    }
                    this.emit('heartbeat', { cursor: this.lastCursor });
                  }
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
              reader.releaseLock();
            }

            if (this.stopping) {
              resolveOnce();
              return;
            }

            if (!settledInitial) {
              throw new Error(
                'El stream SSE cerró antes de recibir notifications/events/active.',
              );
            }

            if (!this.options.reconnect) {
              this.running = false;
              this.emit('close');
              return;
            }

            const delayMs = Math.min(500 * 2 ** attempt, 10_000);
            attempt++;
            await this.waitReconnectDelay(delayMs);
          } catch (err) {
            if (this.stopping || controller.signal.aborted) {
              resolveOnce();
              return;
            }

            const error = err instanceof Error ? err : new Error(String(err));
            if (!settledInitial) {
              rejectOnce(error);
              return;
            }

            this.emit('error', error);
            if (!this.options.reconnect) {
              this.running = false;
              this.emit('close');
              return;
            }

            const delayMs = Math.min(500 * 2 ** attempt, 10_000);
            attempt++;
            await this.waitReconnectDelay(delayMs);
          }
        }

        resolveOnce();
      };

      this.streamLoopPromise = runLoop();
    });
  }

  // =========================================================================
  // Modo 'listen': MCP 2026-07-28 subscriptions/listen + events_poll reactivo
  // =========================================================================

  private leaseTimer?:ReturnType<typeof setInterval>;
  private async connectListenOnce(): Promise<{
    client: Client;
    listenSub: McpSubscription;
  } | null> {
    const reqHeaders = this.buildRequestHeaders();
    const client = new Client(
      { name: this.options.clientName, version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(this.options.url), {
      requestInit: Object.keys(reqHeaders).length > 0 ? { headers: reqHeaders } : undefined,
    });
    await client.connect(transport);
    if (this.stopping) {
      await client.close().catch(() => {});
      return null;
    }
    this.mcpClient = client;

    try {
      if (this.subscriptionId) {
        await client.callTool({name:'events_unsubscribe',arguments:{id:this.subscriptionId}});
        this.subscriptionId=undefined;
      }
      const subResult = await client.callTool({
        name: 'events_subscribe',
        arguments: {
          name: `${this.options.clientName}-${Date.now()}`,
          table: this.options.table,
          operations: this.options.operations,
          filters: this.options.filters,
          ...(this.options.changedFields
            ? { changedFields: this.options.changedFields }
            : {}),
          matchTarget: this.options.matchTarget,
          ttlMs: 60 * 60 * 1000,
        },
      });

      const structured = subResult.structuredContent as {
        subscription: { id: string; resourceUri: string };
        cursor: string;
      };

      if (this.stopping) {
        await client
          .callTool({
            name: 'events_unsubscribe',
            arguments: { id: structured.subscription.id },
          })
          .catch(() => {});
        await client.close().catch(() => {});
        if (this.mcpClient === client) {
          this.mcpClient = undefined;
        }
        return null;
      }

      this.subscriptionId = structured.subscription.id;
      clearInterval(this.leaseTimer);
      this.leaseTimer=setInterval(()=>{
        if(this.stopping||this.mcpClient!==client||this.subscriptionId!==structured.subscription.id)return;
        void client.callTool({name:'events_renew',arguments:{id:structured.subscription.id}}).catch(error=>{if(!this.stopping)this.emit('error',error);});
      },20*60*1000);
      this.leaseTimer.unref?.();
      this.subscriptionUri = structured.subscription.resourceUri;
      if (!this.lastCursor) {
        this.lastCursor = structured.cursor;
      }

      let isDraining = false;
      let needsAnotherDrain = false;

      const drainSubscribedEvents = async (): Promise<void> => {
        if (this.stopping || !this.mcpClient || !this.subscriptionId) {
          return;
        }
        if (isDraining) {
          needsAnotherDrain = true;
          return;
        }
        isDraining = true;
        try {
          do {
            needsAnotherDrain = false;
            let hasMore = true;
            while (hasMore && !this.stopping && this.mcpClient && this.subscriptionId) {
              const previousCursor=this.lastCursor;
              const pollRes = await this.mcpClient.callTool({
                name: 'events_poll',
                arguments: {
                  subscriptionId: this.subscriptionId,
                  cursor: this.lastCursor,
                  limit: 100,
                  ack: true,
                },
              });
              if (this.stopping) {
                return;
              }
              const pollPayload = pollRes.structuredContent as {
                occurrences?: EventOccurrence[];
                events?: DbEventRecord[];
                cursor?: string;
                hasMore?: boolean;
              };
              const list =
                pollPayload.occurrences && pollPayload.occurrences.length > 0
                  ? pollPayload.occurrences
                  : (pollPayload.events ?? []).map((ev) => toEventOccurrence(ev));
              for (const occ of list) {
                this.recordAndEmitOccurrence(occ);
              }
              if (pollPayload.cursor) {
                this.lastCursor = pollPayload.cursor;
              }
              hasMore = Boolean(pollPayload.hasMore);
              if(hasMore && this.lastCursor===previousCursor) throw new Error('El cursor de eventos no avanzó.');
            }
          } while (needsAnotherDrain && !this.stopping);
        } catch (err) {
          if (!this.stopping) {
            this.emit('error', err instanceof Error ? err : new Error(String(err)));
          }
        } finally {
          isDraining = false;
        }
      };

      client.setNotificationHandler('notifications/resources/updated', (notif) => {
        if (this.stopping || notif.params.uri !== this.subscriptionUri) {
          return;
        }
        void drainSubscribedEvents();
      });

      const listenSub = await client.listen({
        resourceSubscriptions: [this.subscriptionUri],
      });
      if (this.stopping) {
        await listenSub.close().catch(() => {});
        await client
          .callTool({
            name: 'events_unsubscribe',
            arguments: { id: structured.subscription.id },
          })
          .catch(() => {});
        await client.close().catch(() => {});
        if (this.mcpClient === client) {
          this.mcpClient = undefined;
          this.subscriptionId = undefined;
          this.listenSub = undefined;
        }
        return null;
      }
      this.listenSub = listenSub;

      await drainSubscribedEvents();
      if (this.stopping) {
        await listenSub.close().catch(() => {});
        await client
          .callTool({
            name: 'events_unsubscribe',
            arguments: { id: structured.subscription.id },
          })
          .catch(() => {});
        await client.close().catch(() => {});
        if (this.mcpClient === client) {
          this.mcpClient = undefined;
          this.subscriptionId = undefined;
          this.listenSub = undefined;
        }
        return null;
      }

      return { client, listenSub };
    } catch (err) {
      await client.close().catch(() => {});
      if (this.mcpClient === client) {
        this.mcpClient = undefined;
      }
      if (this.stopping) {
        return null;
      }
      throw err;
    }
  }

  private async startListenMode(): Promise<void> {
    const connectPromise = this.connectListenOnce();
    this.listenConnectPromise = connectPromise;
    let first: { client: Client; listenSub: McpSubscription } | null;
    try {
      first = await connectPromise;
    } finally {
      if (this.listenConnectPromise === connectPromise) {
        this.listenConnectPromise = undefined;
      }
    }

    if (!first || this.stopping) {
      if (first && this.mcpClient !== first.client) {
        await first.listenSub.close().catch(() => {});
        await first.client.close().catch(() => {});
      }
      return;
    }

    this.emit('active', {
      cursor: this.lastCursor,
      mode: 'listen',
      subscriptionId: this.subscriptionId,
      resourceUri: this.subscriptionUri,
    });

    this.listenLoopPromise = (async () => {
      let current = first;
      let attempt = 0;

      while (!this.stopping) {
        const reason = await new Promise<'remote' | 'stopped' | string>((res) => {
          this.cancelListenSleep = () => res('stopped');
          void current.listenSub.closed.then((r) => {
            this.cancelListenSleep = undefined;
            res(r);
          });
        });

        if (this.stopping || reason !== 'remote') {
          return;
        }

        await current.client.close().catch(() => {});
        if (this.mcpClient === current.client) {
          this.mcpClient = undefined;
          this.listenSub = undefined;
          clearInterval(this.leaseTimer);this.leaseTimer=undefined;
        }

        if (!this.options.reconnect) {
          this.running = false;
          this.emit('error', new Error('El stream subscriptions/listen se cerró remotamente.'));
          this.emit('close');
          return;
        }

        while (!this.stopping) {
          const delayMs = Math.min(500 * 2 ** attempt, 10_000);
          attempt++;
          await this.waitReconnectDelay(delayMs);
          if (this.stopping) {
            return;
          }
          try {
            const nextConnect = this.connectListenOnce();
            this.listenConnectPromise = nextConnect;
            let connected: { client: Client; listenSub: McpSubscription } | null;
            try {
              connected = await nextConnect;
            } finally {
              if (this.listenConnectPromise === nextConnect) {
                this.listenConnectPromise = undefined;
              }
            }
            if (!connected || this.stopping) {
              if (connected && this.mcpClient !== connected.client) {
                await connected.listenSub.close().catch(() => {});
                await connected.client.close().catch(() => {});
              }
              return;
            }
            current = connected;
            attempt = 0;
            this.emit('active', {
              cursor: this.lastCursor,
              mode: 'listen',
              subscriptionId: this.subscriptionId,
              resourceUri: this.subscriptionUri,
            });
            break;
          } catch (err) {
            if (this.stopping) {
              return;
            }
            const error = err instanceof Error ? err : new Error(String(err));
            this.emit('error', error);
          }
        }
      }
    })();
  }
}
