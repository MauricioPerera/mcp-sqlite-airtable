#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { SqliteStore } from './db/sqliteStore.js';
import { EventHub } from './events/eventHub.js';
import { AirtableEngine } from './airtable/airtableEngine.js';
import { AuthStore } from './auth/authStore.js';
import { UiStore } from './ui/uiStore.js';
import { createSqliteMcpServer } from './mcp/createServer.js';
import { startHttpServer } from './mcp/httpServer.js';

export interface ServerCliConfig {
  transport: 'http' | 'stdio';
  dbPath: string;
  host: string;
  port: number;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  apiToken?: string;
  allowPrivateWebhooks: boolean;
}

function splitCsvOption(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ServerCliConfig {
  const rawTransport = env.MCP_TRANSPORT ?? 'http';
  if (rawTransport !== 'http' && rawTransport !== 'stdio') {
    throw new Error(`Invalid MCP_TRANSPORT "${rawTransport}". Expected "http" or "stdio".`);
  }

  let transport: 'http' | 'stdio' = rawTransport;
  let dbPath = env.SQLITE_DB_PATH ?? './data/mcp.sqlite';
  let host = env.MCP_HOST ?? '127.0.0.1';
  let port = Number(env.MCP_PORT ?? '3000');
  let allowedHosts = splitCsvOption(env.MCP_ALLOWED_HOSTS);
  let allowedOrigins = splitCsvOption(env.MCP_ALLOWED_ORIGINS);
  let apiToken = env.MCP_API_TOKEN || undefined;
  let allowPrivateWebhooks = env.MCP_ALLOW_PRIVATE_WEBHOOKS === 'true';

  const requireValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for flag "${flag}".`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--transport') {
      const val = requireValue(arg, i++);
      if (val !== 'http' && val !== 'stdio') {
        throw new Error(`Invalid --transport "${val}". Expected "http" or "stdio".`);
      }
      transport = val;
    } else if (arg === '--db') {
      dbPath = requireValue(arg, i++);
    } else if (arg === '--host') {
      host = requireValue(arg, i++);
    } else if (arg === '--port') {
      const rawPort = requireValue(arg, i++);
      port = Number(rawPort);
    } else if (arg === '--allowed-hosts') {
      allowedHosts = splitCsvOption(requireValue(arg, i++));
    } else if (arg === '--allowed-origins') {
      allowedOrigins = splitCsvOption(requireValue(arg, i++));
    } else if (arg === '--token') {
      apiToken = requireValue(arg, i++);
    } else if (arg === '--allow-private-webhooks') {
      allowPrivateWebhooks = true;
    } else if (arg === '--help' || arg === '-h') {
      console.error(
        [
          'MCP 2026-07-28 SQLite CRUD & Events Server',
          '',
          'Options:',
          '  --transport <http|stdio>     Transport mode (env: MCP_TRANSPORT, default: http)',
          '  --db <path|:memory:>         SQLite database path (env: SQLITE_DB_PATH, default: ./data/mcp.sqlite)',
          '  --host <host>                HTTP bind host (env: MCP_HOST, default: 127.0.0.1)',
          '  --port <port>                HTTP bind port (env: MCP_PORT, default: 3000)',
          '  --allowed-hosts <h1,h2>      Allowed Host headers (env: MCP_ALLOWED_HOSTS)',
          '  --allowed-origins <o1,o2>    Allowed Origin headers (env: MCP_ALLOWED_ORIGINS)',
          '  --token <secret>             Require Bearer token on HTTP routes (env: MCP_API_TOKEN)',
          '  --allow-private-webhooks     Allow private/loopback webhook targets (env: MCP_ALLOW_PRIVATE_WEBHOOKS=true)',
          '  -h, --help                   Show this help',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI flag "${arg}". Use --help to list supported options.`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${port}". Expected an integer between 0 and 65535.`);
  }

  if (dbPath !== ':memory:') {
    dbPath = resolve(dbPath);
  }

  return {
    transport,
    dbPath,
    host,
    port,
    allowedHosts,
    allowedOrigins,
    apiToken,
    allowPrivateWebhooks,
  };
}

export function assertSafeHttpBindConfig(
  config: Pick<ServerCliConfig, 'transport' | 'host' | 'apiToken'>,
  allowUnauthenticatedDev = process.env.ALLOW_UNAUTHENTICATED_DEV === 'true',
): void {
  if (config.transport !== 'http') {
    return;
  }
  const normalizedHost = config.host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback =
    normalizedHost === '127.0.0.1' ||
    normalizedHost === 'localhost' ||
    normalizedHost === '::1';
  if (!isLoopback && !config.apiToken && !allowUnauthenticatedDev) {
    throw new Error(
      `Refusing to bind HTTP server to non-loopback host "${config.host}" without MCP_API_TOKEN / --token. Set --token (or MCP_API_TOKEN), bind to 127.0.0.1, or explicitly opt in with ALLOW_UNAUTHENTICATED_DEV=true.`,
    );
  }
}

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2));
  assertSafeHttpBindConfig(config);

  const logError = (err: Error) => {
    console.error(`[mcp-sqlite-events] ${err.message}`);
  };

  const hub = new EventHub({
    onError: logError,
    allowPrivateWebhooks: config.allowPrivateWebhooks,
  });
  let store: SqliteStore;
  store = new SqliteStore(
    config.dbPath,
    (event) => {
      hub.publishDbEvent(event, store.listSubscriptions());
    },
    () => {
      hub.notifyResourcesListChanged();
    },
  );

  const airtable = new AirtableEngine(store, hub, logError);
  const authStore = new AuthStore(store.getDriver());
  const uiStore = new UiStore(store.getDriver());

  if (config.transport === 'stdio') {
    const stdioHandle = serveStdio(
      () =>
        createSqliteMcpServer(store, hub, {
          trackLiveServer: true,
          airtable,
          authStore,
          uiStore,
        }),
      { onerror: logError },
    );

    const shutdown = async () => {
      await stdioHandle.close();
      airtable.dispose();
      store.close();
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    console.error(
      `[mcp-sqlite-events] Stdio transport ready (MCP 2026-07-28, db=${config.dbPath})`,
    );
    return;
  }

  const httpHandle = await startHttpServer({
    store,
    hub,
    airtable,
    authStore,
    uiStore,
    host: config.host,
    port: config.port,
    allowedHosts: config.allowedHosts,
    allowedOrigins: config.allowedOrigins,
    apiToken: config.apiToken,
    onError: logError,
  });

  console.error(
    `[mcp-sqlite-events] HTTP server listening on ${httpHandle.mcpUrl} (health: ${httpHandle.url}/health, db=${config.dbPath})`,
  );

  const shutdown = async () => {
    await httpHandle.close();
    airtable.dispose();
    store.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  main().catch((err) => {
    console.error('[mcp-sqlite-events] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
