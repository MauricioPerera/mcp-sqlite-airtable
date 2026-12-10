import {getChat,CHAT_STREAM_PATH} from '../chat/chatManager.js';
import {getApiPublications,PUBLISHED_API_PREFIX} from '../api/publications.js';
import {runWithApiHttpContext} from '../auth/authContext.js';
import {canPerform,hasUnrestrictedTableScope} from '../auth/authTypes.js';
import { startWebhookOutbox } from '../events/webhookOutbox.js';
import { getWebhookManager, INCOMING_PREFIX } from '../events/webhookManager.js';
import { handleIncomingWebhook } from './incomingWebhookHttp.js';
import {NavigationStreams} from './navigationStreams.js';
import {readNavigation} from './navigationCatalog.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import type { SqliteStore } from '../db/sqliteStore.js';
import type { EventHub } from '../events/eventHub.js';
import { AirtableEngine } from '../airtable/airtableEngine.js';
import { AuthStore } from '../auth/authStore.js';
import {
  handleOAuthRequest,
  isOAuthEndpointPath,
  OAUTH_TOKEN_PREFIX,
  OAuthStore,
} from '../auth/oauthServer.js';
import { UiStore } from '../ui/uiStore.js';
import { handleUiRequest } from '../ui/htmxRouter.js';
import { runWithPrincipal } from '../auth/authContext.js';
import { ROOT_ADMIN_PRINCIPAL, canReadPhysicalTable, type AuthPrincipal } from '../auth/authTypes.js';
import {
  handleRestApiRequest,
  MAX_API_BODY_BYTES,
} from '../api/restApi.js';
import { createSqliteMcpServer } from './createServer.js';

async function forwardNodeToWebHandler(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  handler: (webReq: Request) => Promise<Response>,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  let bodyBuffer: Buffer | undefined;

  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      totalBytes += buf.length;
      if (totalBytes > MAX_API_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'PayloadTooLarge', message: 'El cuerpo excede 1 MB.' }));
        return;
      }
      chunks.push(buf);
    }
    bodyBuffer = Buffer.concat(chunks);
  }

  const abortController = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.once('close', onResClose);

  try {
    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      const lowerKey = key.toLowerCase();
      // Strip internal path-override headers from external callers
      if (
        lowerKey === 'x-ui-base-path' ||
        lowerKey === 'x-api-base-path' ||
        lowerKey === 'x-oauth-prefix'
      ) {
        continue;
      }
      if (typeof val === 'string') {
        headers.set(key, val);
      } else if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item);
      }
    }

    const webReq = new Request(reqUrl.toString(), {
      method,
      headers,
      body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
      signal: abortController.signal,
    });

    const webRes = await handler(webReq);

    const setCookies = (
      webRes.headers as unknown as { getSetCookie?: () => string[] }
    ).getSetCookie?.() ?? [];
    if (setCookies.length > 0) {
      res.setHeader('set-cookie', setCookies);
    }
    webRes.headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (lowerKey === 'transfer-encoding') return;
      if (lowerKey === 'set-cookie' && setCookies.length > 0) return;
      res.setHeader(key, value);
    });
    res.statusCode = webRes.status;

    if (!webRes.body) {
      res.end();
      return;
    }

    const reader = webRes.body.getReader();
    try {
      while (!abortController.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0 && !res.destroyed) {
          if (!res.write(value)) await new Promise<void>((resolve,reject)=>{
            const done=()=>{res.off('drain',done);res.off('close',done);res.off('error',failed);resolve();};
            const failed=(error:Error)=>{res.off('drain',done);res.off('close',done);reject(error);};
            res.once('drain',done);res.once('close',done);res.once('error',failed);
          });
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (!res.writableEnded) {
        res.end();
      }
    }
  } finally {
    res.off('close', onResClose);
  }
}

function extractNodeBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

function constantTimeTokenMatch(actual: string, expectedToken: string): boolean {
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf8').digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export interface StartHttpServerOptions {
  store: SqliteStore;
  hub: EventHub;
  airtable?: AirtableEngine;
  authStore?: AuthStore;
  uiStore?: UiStore;
  host?: string;
  port?: number;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  apiToken?: string;
  navigationOrigin?: string;
  onError?: (error: Error) => void;
}

export interface HttpServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  mcpUrl: string;
  close: () => Promise<void>;
}

function extractHostname(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function buildOriginMatcher(allowedOrigins?: string[]) {
  if (!allowedOrigins || allowedOrigins.length === 0) {
    return null;
  }
  const exactOrigins = new Set<string>();
  const hostnames = new Set<string>();
  for (const raw of allowedOrigins) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed === '*') {
      exactOrigins.add('*');
      continue;
    }
    if (trimmed.includes('://')) {
      try {
        exactOrigins.add(new URL(trimmed).origin.toLowerCase());
        continue;
      } catch {
        // Fallback below
      }
    }
    hostnames.add(extractHostname(trimmed));
  }

  return (originHeader: string | undefined): string | null => {
    if (!originHeader) return null;
    if (exactOrigins.has('*')) return originHeader;
    try {
      const parsed = new URL(originHeader);
      if (exactOrigins.has(parsed.origin.toLowerCase())) {
        return originHeader;
      }
      if (hostnames.has(parsed.hostname.toLowerCase())) {
        return originHeader;
      }
    } catch {
      return null;
    }
    return null;
  };
}

function applyCorsHeaders(res: ServerResponse, matchedOrigin: string | null): void {
  if (!matchedOrigin) return;
  res.setHeader('Access-Control-Allow-Origin', matchedOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Mcp-Session-Id, Mcp-Protocol-Version',
  );
}

export async function startHttpServer(
  options: StartHttpServerOptions,
): Promise<HttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3000;
  const ownsAirtable = options.airtable === undefined;
  const airtable =
    options.airtable ??
    new AirtableEngine(options.store, options.hub, options.onError);
  const authStore = options.authStore ?? new AuthStore(options.store.getDriver());
  const oauthStore = new OAuthStore(options.store.getDriver());
  options.store.setRootAuthorizationEpoch(options.apiToken?createHash('sha256').update(options.apiToken,'utf8').digest('hex'):undefined);
  const uiStore = options.uiStore ?? new UiStore(options.store.getDriver());

  const publicHost=options.allowedHosts?.map(extractHostname).find(h=>h!=='localhost'&&h!=='127.0.0.1');
  const navigationOrigin=options.navigationOrigin??process.env.AGENTBASE_PUBLIC_ORIGIN??(publicHost?`https://${publicHost}`:`http://${host}:${port}`);
  const navigationStreams=new NavigationStreams(navigationOrigin,options.hub,p=>readNavigation(options.store,airtable,p),p=>options.store.currentPrincipal(p),30*60_000,(p,table)=>canReadPhysicalTable(p,table)&&canPerform(p,'events',{physicalTable:table}));
  const mcpHandler = createMcpHandler(
    () => createSqliteMcpServer(options.store, options.hub, { airtable, authStore, uiStore, navigationStreams }),
    {
      bus: options.hub.bus,
      legacy: 'stateless',
      responseMode: 'auto',
      onerror: options.onError,
    },
  );

  const nodeMcpHandler = toNodeHandler(mcpHandler, {
    onerror: options.onError,
  });

  const normalizedHosts = options.allowedHosts?.map(extractHostname).filter(Boolean);
  const hasWildcardOrigin = options.allowedOrigins?.some((o) => o.trim() === '*') ?? false;
  const normalizedOriginHosts = options.allowedOrigins?.map(extractHostname).filter(Boolean);
  const matchAllowedOrigin = buildOriginMatcher(options.allowedOrigins);

  const validateHost =
    normalizedHosts && normalizedHosts.length > 0
      ? hostHeaderValidation(normalizedHosts)
      : localhostHostValidation();
  const validateOrigin = hasWildcardOrigin
    ? () => true
    : normalizedOriginHosts && normalizedOriginHosts.length > 0
      ? originValidation(normalizedOriginHosts)
      : localhostOriginValidation();

  const webhookManager = getWebhookManager(options.store, options.hub, airtable, authStore);
  const webhookOutbox = startWebhookOutbox(options.store, options.hub, { onError: options.onError });
  const publishedApis=getApiPublications(options.store,airtable,options.hub,authStore);
  const teamChat=getChat(options.store,options.hub,authStore);teamChat.start();
  let shuttingDown = false;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (shuttingDown) { res.writeHead(503, { 'retry-after': '5' }); res.end(); req.resume(); return; }
    if((req.url??'').split('?')[0]===CHAT_STREAM_PATH){
      if(!validateHost(req,res))return;
      const origin=typeof req.headers.origin==='string'?req.headers.origin:undefined;let trusted=!origin;
      if(origin){try{const u=new URL(origin);trusted=Boolean(matchAllowedOrigin?.(origin))||(u.protocol==='https:'&&u.hostname.endsWith('.web-sandbox.oaiusercontent.com'));}catch{}}
      if(!trusted){res.writeHead(403);res.end();return;}if(origin)applyCorsHeaders(res,origin);
      teamChat.stream(req,res,new URL(req.url!,navigationOrigin));return;
    }
    // A separately authenticated metadata-only stream. Do not broaden API CORS.
    if((req.url??'').split('?')[0]==='/agentbase/navigation/stream'){
      if(!validateHost(req,res))return;
      const origin=typeof req.headers.origin==='string'?req.headers.origin:undefined;
      let trusted=!origin;
      if(origin){try{const u=new URL(origin);trusted=Boolean(matchAllowedOrigin?.(origin))||(u.protocol==='https:'&&u.hostname.endsWith('.web-sandbox.oaiusercontent.com'));}catch{}}
      if(!trusted){res.writeHead(403);res.end();return;}
      if(origin)applyCorsHeaders(res,origin);
      navigationStreams.handle(req,res,new URL(req.url!,navigationOrigin));return;
    }
    if((req.url??'').split('?')[0].startsWith(PUBLISHED_API_PREFIX)){
      if(!validateHost(req,res))return;
      const peer=req.socket.remoteAddress,local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer??'');
      const scheme=local&&req.headers['x-forwarded-proto']==='https'?'https':'http';
      let apiUrl:URL;try{apiUrl=new URL(req.url!,`${scheme}://${req.headers.host??host}`);}catch{res.writeHead(400);res.end();return;}
      void forwardNodeToWebHandler(req,res,apiUrl,web=>publishedApis.handle(web,token=>{
        if(options.apiToken&&constantTimeTokenMatch(token,options.apiToken))return ROOT_ADMIN_PRINCIPAL;
        if(token.startsWith(OAUTH_TOKEN_PREFIX))return oauthStore.authenticateAccessToken(token,authStore,options.apiToken?createHash('sha256').update(options.apiToken,'utf8').digest('hex'):undefined,apiUrl.origin+'/mcp');
        return authStore.authenticateToken(token);
      })).catch(()=>{if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});if(!res.writableEnded)res.end(JSON.stringify({error:'ApiUnavailable'}));});return;
    }
    if (!validateHost(req, res) || !validateOrigin(req, res)) {
      return;
    }

    const requestOrigin =
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    let matchedOrigin: string | null = null;
    if (requestOrigin) {
      if (matchAllowedOrigin) {
        matchedOrigin = matchAllowedOrigin(requestOrigin);
        if (!matchedOrigin) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'Forbidden',
              message: 'Origin not allowed.',
            }),
          );
          return;
        }
      } else {
        matchedOrigin = requestOrigin;
      }
      applyCorsHeaders(res, matchedOrigin);
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...(matchedOrigin
          ? {
              'Access-Control-Allow-Origin': matchedOrigin,
              Vary: 'Origin',
            }
          : {}),
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, X-CSRF-Token',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }

    const remoteIp = req.socket?.remoteAddress;
    const isLoopbackPeer =
      remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
    const forwardedProto = isLoopbackPeer
      ? (typeof req.headers['x-forwarded-proto'] === 'string'
          ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
          : undefined)
      : undefined;
    const reqScheme = forwardedProto === 'https' ? 'https' : 'http';

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? '/', `${reqScheme}://${req.headers.host ?? host}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'Bad Request',
          message: 'Malformed request URL or Host header.',
        }),
      );
      return;
    }

    if (reqUrl.pathname.startsWith(INCOMING_PREFIX)) {
      const id = reqUrl.pathname.slice(INCOMING_PREFIX.length);
      void handleIncomingWebhook(req, res, id, webhookManager); return;
    }

    const rootSecretFp = options.apiToken
      ? createHash('sha256').update(options.apiToken, 'utf8').digest('hex')
      : undefined;

    if (isOAuthEndpointPath(reqUrl.pathname)) {
      void forwardNodeToWebHandler(req, res, reqUrl, async (webReq) =>
        (await handleOAuthRequest(webReq, {
          oauthStore,
          authStore,
          origin: reqUrl.origin,
          verifyRootToken: (token) =>
            Boolean(options.apiToken && constantTimeTokenMatch(token, options.apiToken)),
          getRootSecretFingerprint: () => rootSecretFp,
        })) ?? new Response('Not Found', { status: 404 }),
      ).catch((err) => {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: 'InternalError' }));
        }
      });
      return;
    }

    const isUiRoute = reqUrl.pathname === '/app' || reqUrl.pathname.startsWith('/app/');
    const authHeader =
      typeof req.headers.authorization === 'string'
        ? req.headers.authorization
        : undefined;
    const rawBearer = extractNodeBearerToken(authHeader);
    const bearerChallenge = `Bearer resource_metadata="${reqUrl.origin}/.well-known/oauth-protected-resource/mcp"`;

    let principal: AuthPrincipal | null = null;
    if (rawBearer) {
      if (options.apiToken && constantTimeTokenMatch(rawBearer, options.apiToken)) {
        principal = ROOT_ADMIN_PRINCIPAL;
      } else if (rawBearer.startsWith(OAUTH_TOKEN_PREFIX)) {
        principal = oauthStore.authenticateAccessToken(
          rawBearer,
          authStore,
          rootSecretFp,
          `${reqUrl.origin}/mcp`,
        );
      } else {
        principal = authStore.authenticateToken(rawBearer);
      }
      if (!principal) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': bearerChallenge,
        });
        res.end(
          JSON.stringify({
            error: 'Unauthorized',
            message: 'Valid Bearer token required.',
          }),
        );
        return;
      }
    } else if (!isUiRoute && options.apiToken) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': bearerChallenge,
      });
      res.end(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'Valid Bearer token required.',
        }),
      );
      return;
    } else if (!options.apiToken) {
      principal = ROOT_ADMIN_PRINCIPAL;
    }

    if (principal && rawBearer) {
      principal = {...principal, resolveCurrent: () => {
        if (options.apiToken && constantTimeTokenMatch(rawBearer, options.apiToken)) return ROOT_ADMIN_PRINCIPAL;
        return rawBearer.startsWith(OAUTH_TOKEN_PREFIX)
          ? oauthStore.authenticateAccessToken(rawBearer, authStore, rootSecretFp, `${reqUrl.origin}/mcp`)
          : authStore.authenticateToken(rawBearer);
      }};
    }
    if (isUiRoute) {
      void forwardNodeToWebHandler(req, res, reqUrl, (webReq) =>
        handleUiRequest(webReq, {
          uiStore,
          store: options.store,
          airtable,
          hub: options.hub,
          authStore,
          principal,
          clientIp: remoteIp,
          trustProxyHeaders: isLoopbackPeer,
          verifyRootToken: (token) =>
            Boolean(options.apiToken && constantTimeTokenMatch(token, options.apiToken)),
          getRootSecretFingerprint: () => rootSecretFp,
        }),
      ).catch((err) => {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        }
        if (!res.writableEnded) {
          res.end('Internal Server Error');
        }
      });
      return;
    }

    const effectivePrincipal = principal ?? ROOT_ADMIN_PRINCIPAL;

    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      const payload = {
        status: 'ok',
        protocolRevision: '2026-07-28',
        extensions: ['io.modelcontextprotocol/events'],
        tables: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?options.store.listTables().length:undefined,
        bases: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?airtable.listBases().length:undefined,
        views: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?airtable.listViews().length:undefined,
        activeSubscriptions: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?options.store.listSubscriptions().length:undefined,
        latestEventSeq: hasUnrestrictedTableScope(effectivePrincipal,['read','events'])?options.store.getLatestSeq():undefined,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (reqUrl.pathname === '/api/v1' || reqUrl.pathname.startsWith('/api/v1/')) {
      void forwardNodeToWebHandler(req, res, reqUrl, (webReq) =>
        handleRestApiRequest(webReq, {
          store: options.store,
          airtable,
          hub: options.hub,
          principal: effectivePrincipal,
          uiStore,
        }),
      ).catch((err) => {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ ok: false, error: 'InternalError' }));
        }
      });
      return;
    }

    if (reqUrl.pathname === '/mcp') {
      void runWithPrincipal(effectivePrincipal, () => runWithApiHttpContext({origin:new URL(navigationOrigin).port==='0'?reqUrl.origin:navigationOrigin,bearer:rawBearer??undefined},()=>nodeMcpHandler(req,res))).catch((err) => {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ ok: false, error: 'InternalError' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: 'Not Found',
        endpoints: ['/mcp', '/health', '/api/v1/openapi.json', '/app'],
      }),
    );
  });

  // Disable Node's default 5-minute requestTimeout so long-lived SSE streams stay open
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;
  let closed = false;

  return {
    server,
    host,
    port: actualPort,
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    close: async () => {
      if (closed) return;
      closed = true;
      shuttingDown = true;
      // Stop incoming connections before draining durable outbound work.
      server.closeAllConnections?.();
      await mcpHandler.close();
      if (ownsAirtable) {
        airtable.dispose();
      }
      await webhookOutbox.close();
      navigationStreams.close();
      await teamChat.close();
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    },
  };
}
