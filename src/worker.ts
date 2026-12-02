import { Agent, getAgentByName } from 'agents';
import { createMcpHandler } from 'agents/mcp/server';
import {
  DurableObjectSqlDriver,
  type DurableObjectStorageLike,
} from './db/durableObjectSqlDriver.js';
import { SqliteStoreCore } from './db/sqliteStoreCore.js';
import { EventHub } from './events/eventHub.js';
import { AirtableEngine } from './airtable/airtableEngine.js';
import { AuthStore } from './auth/authStore.js';
import { runWithPrincipal } from './auth/authContext.js';
import {
  ROOT_ADMIN_PRINCIPAL,
  USER_TOKEN_PREFIX,
  type AuthPrincipal,
} from './auth/authTypes.js';
import { createSqliteMcpServer } from './mcp/createServer.js';
import { handleRestApiRequest } from './api/restApi.js';

export interface Env {
  AIRTABLE_MCP: DurableObjectNamespace<AirtableMcpAgent>;
  MCP_API_TOKEN?: string;
  ALLOWED_ORIGINS?: string;
  ALLOWED_HOSTNAMES?: string;
  ALLOW_UNAUTHENTICATED_DEV?: string;
  ALLOW_PRIVATE_WEBHOOKS?: string;
}

const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALLOWED_CORS_METHODS = 'GET, POST, PATCH, PUT, DELETE, OPTIONS';
const ALLOWED_CORS_HEADERS =
  'Content-Type, Accept, Authorization, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, X-Workspace-Id';

export interface ParsedAllowedOrigins {
  wildcard: boolean;
  hostnames: string[];
  bareHostnames: string[];
  exactOrigins: string[];
}

export function parseAllowedOrigins(raw: string | undefined): ParsedAllowedOrigins {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { wildcard: false, hostnames: [], bareHostnames: [], exactOrigins: [] };
  }
  if (trimmed === '*') {
    return { wildcard: true, hostnames: [], bareHostnames: [], exactOrigins: [] };
  }

  const hostnames = new Set<string>();
  const bareHostnames = new Set<string>();
  const exactOrigins = new Set<string>();

  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry.includes('://')) {
      try {
        const parsed = new URL(entry);
        if (parsed.hostname) {
          hostnames.add(parsed.hostname.toLowerCase());
          exactOrigins.add(parsed.origin.toLowerCase());
        }
      } catch {
        // Ignore invalid origin URLs
      }
    } else {
      const lower = entry.toLowerCase();
      hostnames.add(lower);
      bareHostnames.add(lower);
    }
  }

  return {
    wildcard: false,
    hostnames: [...hostnames],
    bareHostnames: [...bareHostnames],
    exactOrigins: [...exactOrigins],
  };
}

export function resolveCorsHeaders(
  request: Request,
  rawAllowedOrigins: string | undefined,
): Record<string, string> {
  const parsed = parseAllowedOrigins(rawAllowedOrigins);
  if (parsed.wildcard) {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': ALLOWED_CORS_METHODS,
      'Access-Control-Allow-Headers': ALLOWED_CORS_HEADERS,
    };
  }

  const originHeader = request.headers.get('origin')?.trim();
  if (!originHeader) {
    return {};
  }

  let matched = false;
  try {
    const originUrl = new URL(originHeader);
    const originLower = originUrl.origin.toLowerCase();
    const hostLower = originUrl.hostname.toLowerCase();
    if (
      parsed.exactOrigins.includes(originLower) ||
      parsed.bareHostnames.includes(hostLower)
    ) {
      matched = true;
    }
  } catch {
    matched = false;
  }

  if (!matched) {
    return {};
  }

  return {
    'Access-Control-Allow-Origin': originHeader,
    'Access-Control-Allow-Methods': ALLOWED_CORS_METHODS,
    'Access-Control-Allow-Headers': ALLOWED_CORS_HEADERS,
    Vary: 'Origin',
  };
}

function withCorsHeaders(response: Response, corsHeaders: Record<string, string>): Response {
  const entries = Object.entries(corsHeaders);
  if (entries.length === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [k, v] of entries) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

export async function verifyBearerToken(
  authHeader: string | null,
  expectedToken: string,
): Promise<boolean> {
  const token = extractBearerToken(authHeader);
  if (!token || !expectedToken) {
    return false;
  }
  const encoder = new TextEncoder();
  const [actualDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(token)),
    crypto.subtle.digest('SHA-256', encoder.encode(expectedToken)),
  ]);
  const a = new Uint8Array(actualDigest);
  const b = new Uint8Array(expectedDigest);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export class AirtableMcpAgent extends Agent<Env> {
  private runtime?: {
    store: SqliteStoreCore;
    hub: EventHub;
    airtable: AirtableEngine;
    authStore: AuthStore;
    mcpHandler: ReturnType<typeof createMcpHandler>;
  };

  private ensureRuntime() {
    if (this.runtime) {
      return this.runtime;
    }

    const logError = (err: Error) => {
      console.error(`[mcp-airtable-do] ${err.message}`);
    };

    const waitUntil = (promise: Promise<unknown>) => {
      this.ctx.waitUntil(promise);
    };

    const driver = new DurableObjectSqlDriver(
      this.ctx.storage as unknown as DurableObjectStorageLike,
    );

    const hub = new EventHub({
      onError: logError,
      waitUntil,
      allowPrivateWebhooks: this.env.ALLOW_PRIVATE_WEBHOOKS === 'true',
    });
    const store = new SqliteStoreCore(
      driver,
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const airtable = new AirtableEngine(store, hub, logError);
    const authStore = new AuthStore(driver);

    const parsedOrigins = parseAllowedOrigins(this.env.ALLOWED_ORIGINS);
    const allowedOriginHostnames: string[] | '*' | undefined = parsedOrigins.wildcard
      ? '*'
      : parsedOrigins.hostnames.length > 0
        ? parsedOrigins.hostnames
        : undefined;

    const allowedHostnames = this.env.ALLOWED_HOSTNAMES
      ? this.env.ALLOWED_HOSTNAMES.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const mcpHandler = createMcpHandler(
      () => createSqliteMcpServer(store, hub, { airtable, authStore }),
      {
        route: '/mcp',
        legacy: 'stateless',
        responseMode: 'auto',
        ...(allowedHostnames && allowedHostnames.length > 0 ? { allowedHostnames } : {}),
        ...(allowedOriginHostnames !== undefined ? { allowedOriginHostnames } : {}),
        corsOptions: false,
        onerror: logError,
      },
    );

    hub.addNotifier(mcpHandler.notify);

    this.runtime = { store, hub, airtable, authStore, mcpHandler };
    return this.runtime;
  }

  private async resolvePrincipal(
    request: Request,
    authStore: AuthStore,
  ): Promise<
    | { ok: true; principal: AuthPrincipal }
    | { ok: false; status: 401 | 503; response: Response }
  > {
    const corsHeaders = resolveCorsHeaders(request, this.env.ALLOWED_ORIGINS);
    const authHeader = request.headers.get('authorization');
    const rawToken = extractBearerToken(authHeader);

    if (rawToken) {
      if (this.env.MCP_API_TOKEN && (await verifyBearerToken(authHeader, this.env.MCP_API_TOKEN))) {
        return { ok: true, principal: ROOT_ADMIN_PRINCIPAL };
      }
      const userPrincipal = authStore.authenticateToken(rawToken);
      if (userPrincipal) {
        return { ok: true, principal: userPrincipal };
      }
      return {
        ok: false,
        status: 401,
        response: withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
          ),
          corsHeaders,
        ),
      };
    }

    if (this.env.MCP_API_TOKEN) {
      return {
        ok: false,
        status: 401,
        response: withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
          ),
          corsHeaders,
        ),
      };
    }

    if (this.env.ALLOW_UNAUTHENTICATED_DEV === 'true') {
      return { ok: true, principal: ROOT_ADMIN_PRINCIPAL };
    }

    return {
      ok: false,
      status: 503,
      response: withCorsHeaders(
        Response.json(
          {
            error: 'Service Unavailable',
            message:
              'Server authentication is not configured. Set MCP_API_TOKEN or explicitly set ALLOW_UNAUTHENTICATED_DEV=true for local development.',
          },
          { status: 503 },
        ),
        corsHeaders,
      ),
    };
  }

  override async onRequest(request: Request): Promise<Response> {
    const { store, hub, airtable, authStore, mcpHandler } = this.ensureRuntime();
    const url = new URL(request.url);
    const corsHeaders = resolveCorsHeaders(request, this.env.ALLOWED_ORIGINS);

    const auth = await this.resolvePrincipal(request, authStore);
    if (!auth.ok) {
      return auth.response;
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      return withCorsHeaders(
        Response.json({
          status: 'ok',
          runtime: 'cloudflare-workers-agents',
          protocolRevision: '2026-07-28',
          extensions: ['io.modelcontextprotocol/events'],
          tables: store.listTables().length,
          bases: airtable.listBases().length,
          views: airtable.listViews().length,
          activeSubscriptions: store.listSubscriptions().length,
          latestEventSeq: store.getLatestSeq(),
        }),
        corsHeaders,
      );
    }

    if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
      const response = await handleRestApiRequest(request, {
        store,
        airtable,
        hub,
        principal: auth.principal,
      });
      return withCorsHeaders(response, corsHeaders);
    }

    if (url.pathname === '/mcp') {
      const response = await runWithPrincipal(auth.principal, () =>
        mcpHandler(request, this.env, this.ctx as unknown as ExecutionContext),
      );
      return withCorsHeaders(response, corsHeaders);
    }

    return withCorsHeaders(
      Response.json(
        {
          error: 'Not Found',
          endpoints: [
            '/mcp',
            '/health',
            '/api/v1/openapi.json',
            '/w/<workspaceId>/mcp',
            '/w/<workspaceId>/health',
            '/w/<workspaceId>/api/v1/openapi.json',
          ],
        },
        { status: 404 },
      ),
      corsHeaders,
    );
  }
}

export type WorkspaceRouteResult =
  | { ok: true; workspaceId: string; targetUrl: URL }
  | { ok: false; status: 400; error: string };

export function resolveWorkspaceRoute(request: Request): WorkspaceRouteResult {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/w/')) {
    const match = /^\/w\/([^/]+)(\/(?:mcp|health|api\/v1(?:\/.*)?))$/.exec(url.pathname);
    if (!match || !WORKSPACE_ID_RE.test(match[1])) {
      return {
        ok: false,
        status: 400,
        error:
          'Invalid workspace route. Expected /w/<workspaceId>/mcp, /health, or /api/v1/... with 1-64 characters [A-Za-z0-9_-].',
      };
    }
    const targetUrl = new URL(request.url);
    targetUrl.pathname = match[2];
    return { ok: true, workspaceId: match[1], targetUrl };
  }

  const rawHeader = request.headers.get('x-workspace-id');
  if (rawHeader !== null) {
    const trimmed = rawHeader.trim();
    if (!trimmed || !WORKSPACE_ID_RE.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error:
          'Invalid X-Workspace-Id header. Expected 1-64 characters matching [A-Za-z0-9_-].',
      };
    }
    return { ok: true, workspaceId: trimmed, targetUrl: url };
  }

  return { ok: true, workspaceId: 'default', targetUrl: url };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const corsHeaders = resolveCorsHeaders(request, env.ALLOWED_ORIGINS);

    if (request.method === 'OPTIONS') {
      if (request.headers.get('origin') && Object.keys(corsHeaders).length === 0) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    const rawToken = extractBearerToken(request.headers.get('authorization'));
    const hasRootSecret = Boolean(env.MCP_API_TOKEN);
    const allowUnauth = env.ALLOW_UNAUTHENTICATED_DEV === 'true';

    if (!hasRootSecret && !allowUnauth) {
      return withCorsHeaders(
        Response.json(
          {
            error: 'Service Unavailable',
            message:
              'Server authentication is not configured. Set MCP_API_TOKEN or explicitly set ALLOW_UNAUTHENTICATED_DEV=true for local development.',
          },
          { status: 503 },
        ),
        corsHeaders,
      );
    }

    if (rawToken) {
      const isRootMatch =
        hasRootSecret &&
        (await verifyBearerToken(request.headers.get('authorization'), env.MCP_API_TOKEN!));
      const isUserScopedToken = rawToken.startsWith(USER_TOKEN_PREFIX);
      if (!isRootMatch && !isUserScopedToken) {
        return withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            {
              status: 401,
              headers: { 'WWW-Authenticate': 'Bearer' },
            },
          ),
          corsHeaders,
        );
      }
    } else if (hasRootSecret) {
      return withCorsHeaders(
        Response.json(
          { error: 'Unauthorized', message: 'Valid Bearer token required.' },
          {
            status: 401,
            headers: { 'WWW-Authenticate': 'Bearer' },
          },
        ),
        corsHeaders,
      );
    }

    const route = resolveWorkspaceRoute(request);
    if (!route.ok) {
      return withCorsHeaders(
        Response.json(
          { error: 'Bad Request', message: route.error },
          { status: route.status },
        ),
        corsHeaders,
      );
    }

    const agent = await getAgentByName<Env, AirtableMcpAgent>(
      env.AIRTABLE_MCP,
      route.workspaceId,
    );

    const forwarded =
      route.targetUrl.href === request.url
        ? request
        : new Request(route.targetUrl.toString(), request);

    const response = await agent.fetch(forwarded);
    return withCorsHeaders(response, corsHeaders);
  },
};
