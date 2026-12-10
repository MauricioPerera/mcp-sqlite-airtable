import { createHash } from 'node:crypto';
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
import {
  handleOAuthRequest,
  isOAuthEndpointPath,
  OAUTH_TOKEN_PREFIX,
  OAuthStore,
} from './auth/oauthServer.js';
import { UiStore } from './ui/uiStore.js';
import { handleUiRequest } from './ui/htmxRouter.js';
import { runWithPrincipal } from './auth/authContext.js';
import {
  hasUnrestrictedTableScope,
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
  'Content-Type, Accept, Authorization, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, X-Workspace-Id, X-CSRF-Token';

export function isAllowedHostname(
  request: Request,
  rawAllowedHostnames: string | undefined,
): boolean {
  const trimmed = rawAllowedHostnames?.trim();
  if (!trimmed) return true;
  const allowed = new Set(
    trimmed
      .split(',')
      .map((entry) => entry.trim().toLowerCase().replace(/:\d+$/, ''))
      .filter(Boolean),
  );
  if (allowed.size === 0) return true;

  let reqHostname = '';
  try {
    reqHostname = new URL(request.url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const hostHeader = request.headers.get('host')?.trim();
  if (hostHeader) {
    try {
      const parsedHost = new URL(`http://${hostHeader}`).hostname.toLowerCase();
      if (!allowed.has(parsedHost)) return false;
    } catch {
      return false;
    }
  }
  return allowed.has(reqHostname);
}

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
    oauthStore: OAuthStore;
    uiStore: UiStore;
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
      supportsManagedWebhooks: false,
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
    const oauthStore = new OAuthStore(driver);
    store.setRootAuthorizationEpoch(this.env.MCP_API_TOKEN?createHash('sha256').update(this.env.MCP_API_TOKEN,'utf8').digest('hex'):undefined);
    const uiStore = new UiStore(driver);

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
      () => createSqliteMcpServer(store, hub, { airtable, authStore, uiStore, runtime:'worker' }),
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

    this.runtime = { store, hub, airtable, authStore, oauthStore, uiStore, mcpHandler };
    return this.runtime;
  }

  private async resolvePrincipal(
    request: Request,
    authStore: AuthStore,
    oauthStore: OAuthStore,
    oauthPrefix: string,
    allowAnonymous = false,
  ): Promise<
    | { ok: true; principal: AuthPrincipal | null }
    | { ok: false; status: 401 | 503; response: Response }
  > {
    const url = new URL(request.url);
    const corsHeaders = resolveCorsHeaders(request, this.env.ALLOWED_ORIGINS);
    const authHeader = request.headers.get('authorization');
    const rawToken = extractBearerToken(authHeader);
    const rootSecretFp = this.env.MCP_API_TOKEN
      ? createHash('sha256').update(this.env.MCP_API_TOKEN, 'utf8').digest('hex')
      : undefined;
    const expectedResource = `${url.origin}${oauthPrefix}/mcp`;
    const bearerChallenge = `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource${oauthPrefix}/mcp"`;

    if (rawToken) {
      if (this.env.MCP_API_TOKEN && (await verifyBearerToken(authHeader, this.env.MCP_API_TOKEN))) {
        return { ok: true, principal: ROOT_ADMIN_PRINCIPAL };
      }
      const userPrincipal = rawToken.startsWith(OAUTH_TOKEN_PREFIX)
        ? oauthStore.authenticateAccessToken(rawToken, authStore, rootSecretFp, expectedResource)
        : authStore.authenticateToken(rawToken);
      if (userPrincipal) {
        return { ok: true, principal: userPrincipal };
      }
      return {
        ok: false,
        status: 401,
        response: withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            { status: 401, headers: { 'WWW-Authenticate': bearerChallenge } },
          ),
          corsHeaders,
        ),
      };
    }

    if (this.env.MCP_API_TOKEN) {
      if (allowAnonymous) {
        return { ok: true, principal: null };
      }
      return {
        ok: false,
        status: 401,
        response: withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            { status: 401, headers: { 'WWW-Authenticate': bearerChallenge } },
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
    const corsHeaders = resolveCorsHeaders(request, this.env.ALLOWED_ORIGINS);
    if (!isAllowedHostname(request, this.env.ALLOWED_HOSTNAMES)) {
      return withCorsHeaders(
        Response.json(
          { error: 'Forbidden', message: 'Host header not allowed.' },
          { status: 403 },
        ),
        corsHeaders,
      );
    }

    const url = new URL(request.url);
    const isOAuthRoute = isOAuthEndpointPath(url.pathname);
    const isUiRoute = url.pathname === '/app' || url.pathname.startsWith('/app/');
    const rawOAuthPrefix = request.headers.get('x-oauth-prefix')?.trim() ?? '';
    const oauthPrefix = /^\/w\/[A-Za-z0-9_-]{1,64}$/.test(rawOAuthPrefix) ? rawOAuthPrefix : '';

    if (!this.runtime && !isOAuthRoute) {
      const authHeader = request.headers.get('authorization');
      const rawBearer = extractBearerToken(authHeader);
      if (isUiRoute && !rawBearer) {
        try {
          const storage = this.ctx.storage as unknown as DurableObjectStorageLike;
          const rows = storage.sql
            .exec<{ name: string }>(
              `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '_mcp_ui_pages'`,
            )
            .toArray();
          if (rows.length === 0) {
            return withCorsHeaders(
              new Response('<h1>404 Not Found</h1><p>Workspace UI not initialized.</p>', {
                status: 404,
                headers: {
                  'content-type': 'text/html; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-content-type-options': 'nosniff',
                },
              }),
              corsHeaders,
            );
          }
        } catch {
          // Fallback to runtime initialization if mock storage differs
        }
      } else if (
        rawBearer &&
        (rawBearer.startsWith(USER_TOKEN_PREFIX) || rawBearer.startsWith(OAUTH_TOKEN_PREFIX))
      ) {
        const isRootSecret =
          Boolean(this.env.MCP_API_TOKEN) &&
          (await verifyBearerToken(authHeader, this.env.MCP_API_TOKEN!));
        if (!isRootSecret) {
          const checkTable = rawBearer.startsWith(OAUTH_TOKEN_PREFIX)
            ? '_mcp_oauth_tokens'
            : '_mcp_users';
          try {
            const storage = this.ctx.storage as unknown as DurableObjectStorageLike;
            const rows = storage.sql
              .exec<{ name: string }>(
                `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '${checkTable}'`,
              )
              .toArray();
            if (rows.length === 0) {
              const bearerChallenge = `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource${oauthPrefix}/mcp"`;
              return withCorsHeaders(
                Response.json(
                  { error: 'Unauthorized', message: 'Valid Bearer token required.' },
                  { status: 401, headers: { 'WWW-Authenticate': bearerChallenge } },
                ),
                corsHeaders,
              );
            }
          } catch {
            // Fallback to runtime initialization if mock storage differs
          }
        }
      }
    }

    const { store, hub, airtable, authStore, oauthStore, uiStore, mcpHandler } = this.ensureRuntime();

    if (isOAuthRoute) {
      const rootSecretFp = this.env.MCP_API_TOKEN
        ? createHash('sha256').update(this.env.MCP_API_TOKEN, 'utf8').digest('hex')
        : undefined;
      const oauthRes = await handleOAuthRequest(request, {
        oauthStore,
        authStore,
        origin: url.origin,
        workspacePrefix: oauthPrefix,
        verifyRootToken: (token) =>
          Boolean(this.env.MCP_API_TOKEN) &&
          verifyBearerToken(`Bearer ${token}`, this.env.MCP_API_TOKEN!),
        getRootSecretFingerprint: () => rootSecretFp,
      });
      if (oauthRes) {
        return withCorsHeaders(oauthRes, corsHeaders);
      }
    }

    const auth = await this.resolvePrincipal(request, authStore, oauthStore, oauthPrefix, isUiRoute);
    if (!auth.ok) {
      return auth.response;
    }

    if(auth.principal){
      const raw=extractBearerToken(request.headers.get('authorization'));
      const original=auth.principal;
      const fp=this.env.MCP_API_TOKEN?createHash('sha256').update(this.env.MCP_API_TOKEN,'utf8').digest('hex'):undefined;
      auth.principal={...original,resolveCurrent:()=>{
        if(!raw)return original.isRootAdmin?original:authStore.getPrincipalById(original.id);
        if(raw===this.env.MCP_API_TOKEN)return ROOT_ADMIN_PRINCIPAL;
        return raw.startsWith(OAUTH_TOKEN_PREFIX)?oauthStore.authenticateAccessToken(raw,authStore,fp,`${url.origin}${oauthPrefix}/mcp`):authStore.authenticateToken(raw);
      }};
    }
    if (isUiRoute) {
      const rootSecretFp = this.env.MCP_API_TOKEN
        ? createHash('sha256').update(this.env.MCP_API_TOKEN, 'utf8').digest('hex')
        : undefined;
      try {
        const response = await handleUiRequest(request, {
          uiStore,
          store,
          airtable,
          hub,
          authStore,
          principal: auth.principal,
          trustProxyHeaders: true,
          verifyRootToken: (token) =>
            Boolean(this.env.MCP_API_TOKEN) &&
            verifyBearerToken(`Bearer ${token}`, this.env.MCP_API_TOKEN!),
          getRootSecretFingerprint: () => rootSecretFp,
        });
        return withCorsHeaders(response, corsHeaders);
      } catch {
        return withCorsHeaders(
          new Response('<h1>500 Internal Error</h1>', {
            status: 500,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          }),
          corsHeaders,
        );
      }
    }

    const effectivePrincipal = auth.principal ?? ROOT_ADMIN_PRINCIPAL;

    if (url.pathname === '/health' && request.method === 'GET') {
      return withCorsHeaders(
        Response.json({
          status: 'ok',
          runtime: 'cloudflare-workers-agents',
          protocolRevision: '2026-07-28',
          extensions: ['io.modelcontextprotocol/events'],
          tables: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?store.listTables().length:undefined,
          bases: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?airtable.listBases().length:undefined,
          views: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?airtable.listViews().length:undefined,
          activeSubscriptions: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?store.listSubscriptions().length:undefined,
          latestEventSeq: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?store.getLatestSeq():undefined,
        }),
        corsHeaders,
      );
    }

    if (url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
      const response = await handleRestApiRequest(request, {
        store,
        airtable,
        hub,
        principal: effectivePrincipal,
        uiStore,
      });
      return withCorsHeaders(response, corsHeaders);
    }

    if (url.pathname === '/mcp') {
      const response = await runWithPrincipal(effectivePrincipal, () =>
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
            '/app',
            '/w/<workspaceId>/mcp',
            '/w/<workspaceId>/health',
            '/w/<workspaceId>/api/v1/openapi.json',
            '/w/<workspaceId>/app',
          ],
        },
        { status: 404 },
      ),
      corsHeaders,
    );
  }
}

export type WorkspaceRouteResult =
  | {
      ok: true;
      workspaceId: string;
      targetUrl: URL;
      uiBasePath: string;
      apiBasePath: string;
      oauthPrefix?: string;
    }
  | { ok: false; status: 400; error: string };

export function resolveWorkspaceRoute(request: Request): WorkspaceRouteResult {
  const url = new URL(request.url);

  // RFC 9728 / RFC 8414 workspace-scoped well-known paths:
  // /.well-known/oauth-protected-resource/w/<ws>/mcp or /.well-known/oauth-authorization-server/w/<ws>
  const wkMatch =
    /^(\/\.well-known\/oauth-(?:protected-resource|authorization-server))\/w\/([^/]+)(\/.*)?$/.exec(
      url.pathname,
    );
  if (wkMatch) {
    if (!WORKSPACE_ID_RE.test(wkMatch[2])) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid workspaceId in OAuth well-known metadata route.',
      };
    }
    const targetUrl = new URL(request.url);
    targetUrl.pathname = `${wkMatch[1]}${wkMatch[3] ?? ''}`;
    return {
      ok: true,
      workspaceId: wkMatch[2],
      targetUrl,
      uiBasePath: `/w/${wkMatch[2]}/app`,
      apiBasePath: `/w/${wkMatch[2]}/api/v1`,
      oauthPrefix: `/w/${wkMatch[2]}`,
    };
  }

  if (url.pathname.startsWith('/w/')) {
    const match =
      /^\/w\/([^/]+)(\/(?:mcp|health|api\/v1(?:\/.*)?|app(?:\/.*)?|oauth\/.*|\.well-known\/oauth-(?:protected-resource|authorization-server)(?:\/.*)?))$/.exec(
        url.pathname,
      );
    if (!match || !WORKSPACE_ID_RE.test(match[1])) {
      return {
        ok: false,
        status: 400,
        error:
          'Invalid workspace route. Expected /w/<workspaceId>/mcp, /health, /api/v1/..., /app/..., or /oauth/... with 1-64 characters [A-Za-z0-9_-].',
      };
    }
    const targetUrl = new URL(request.url);
    targetUrl.pathname = match[2];
    return {
      ok: true,
      workspaceId: match[1],
      targetUrl,
      uiBasePath: `/w/${match[1]}/app`,
      apiBasePath: `/w/${match[1]}/api/v1`,
      oauthPrefix: `/w/${match[1]}`,
    };
  }

  const rawHeader = request.headers.get('x-workspace-id');
  if (rawHeader !== null) {
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      return {
        ok: false,
        status: 400,
        error:
          'X-Workspace-Id header is not supported on /app routes; use /w/<workspaceId>/app/...',
      };
    }
    const trimmed = rawHeader.trim();
    if (!trimmed || !WORKSPACE_ID_RE.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error:
          'Invalid X-Workspace-Id header. Expected 1-64 characters matching [A-Za-z0-9_-].',
      };
    }
    return {
      ok: true,
      workspaceId: trimmed,
      targetUrl: url,
      uiBasePath: '/app',
      apiBasePath: '/api/v1',
      oauthPrefix: '',
    };
  }

  return {
    ok: true,
    workspaceId: 'default',
    targetUrl: url,
    uiBasePath: '/app',
    apiBasePath: '/api/v1',
    oauthPrefix: '',
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const corsHeaders = resolveCorsHeaders(request, env.ALLOWED_ORIGINS);
    if (!isAllowedHostname(request, env.ALLOWED_HOSTNAMES)) {
      return withCorsHeaders(
        Response.json(
          { error: 'Forbidden', message: 'Host header not allowed.' },
          { status: 403 },
        ),
        corsHeaders,
      );
    }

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

    const isUiRoute =
      route.targetUrl.pathname === '/app' || route.targetUrl.pathname.startsWith('/app/');
    const isOAuthRoute = isOAuthEndpointPath(route.targetUrl.pathname);
    const oauthPrefix = route.oauthPrefix ?? '';
    const edgeOrigin = new URL(request.url).origin;
    const edgeChallenge = `Bearer resource_metadata="${edgeOrigin}/.well-known/oauth-protected-resource${oauthPrefix}/mcp"`;

    if (rawToken) {
      const isRootMatch =
        hasRootSecret &&
        (await verifyBearerToken(request.headers.get('authorization'), env.MCP_API_TOKEN!));
      const isUserOrOAuthToken =
        rawToken.startsWith(USER_TOKEN_PREFIX) || rawToken.startsWith(OAUTH_TOKEN_PREFIX);
      if (!isRootMatch && !isUserOrOAuthToken) {
        return withCorsHeaders(
          Response.json(
            { error: 'Unauthorized', message: 'Valid Bearer token required.' },
            {
              status: 401,
              headers: { 'WWW-Authenticate': edgeChallenge },
            },
          ),
          corsHeaders,
        );
      }
    } else if (!isUiRoute && !isOAuthRoute && hasRootSecret) {
      return withCorsHeaders(
        Response.json(
          { error: 'Unauthorized', message: 'Valid Bearer token required.' },
          {
            status: 401,
            headers: { 'WWW-Authenticate': edgeChallenge },
          },
        ),
        corsHeaders,
      );
    }

    const agent = await getAgentByName<Env, AirtableMcpAgent>(
      env.AIRTABLE_MCP,
      route.workspaceId,
    );

    const baseRequest =
      route.targetUrl.href === request.url
        ? request
        : new Request(route.targetUrl.toString(), request);

    const isApiRoute =
      route.targetUrl.pathname === '/api/v1' || route.targetUrl.pathname.startsWith('/api/v1/');

    let forwarded = baseRequest;
    if (
      isUiRoute ||
      isApiRoute ||
      oauthPrefix ||
      request.headers.has('x-ui-base-path') ||
      request.headers.has('x-api-base-path') ||
      request.headers.has('x-oauth-prefix')
    ) {
      const forwardHeaders = new Headers(baseRequest.headers);
      forwardHeaders.delete('x-ui-base-path');
      forwardHeaders.delete('x-api-base-path');
      forwardHeaders.delete('x-oauth-prefix');
      if (isUiRoute) {
        forwardHeaders.set('x-ui-base-path', route.uiBasePath);
      }
      if (isApiRoute) {
        forwardHeaders.set('x-api-base-path', route.apiBasePath);
      }
      if (oauthPrefix) {
        forwardHeaders.set('x-oauth-prefix', oauthPrefix);
      }
      forwarded = new Request(baseRequest, { headers: forwardHeaders });
    }

    const response = await agent.fetch(forwarded);
    return withCorsHeaders(response, corsHeaders);
  },
};
