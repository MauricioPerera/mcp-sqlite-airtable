import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { AirtableEngine } from '../src/airtable/airtableEngine.js';
import { EventHub } from '../src/events/eventHub.js';
import { AuthStore } from '../src/auth/authStore.js';
import { startHttpServer } from '../src/mcp/httpServer.js';
import { signStandardWebhook } from '../src/events/webhookDispatcher.js';
import { OAUTH_TOKEN_PREFIX, OAuthStore } from '../src/auth/oauthServer.js';
import worker, { AirtableMcpAgent, type Env } from '../src/worker.js';
import type { DurableObjectStorageLike } from '../src/db/durableObjectSqlDriver.js';

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function extractPendingId(html: string): string {
  const match = /name="pending_id"\s+value="([^"]+)"/.exec(html);
  if (!match) {
    throw new Error('pending_id hidden input not found in authorize HTML');
  }
  return match[1];
}

function createSqliteBackedDoStorage(db: DatabaseSync): DurableObjectStorageLike & {
  kv: {
    get: (key: string) => unknown;
    put: (key: string, value: unknown) => void;
    delete: (key: string) => boolean;
    list: () => Map<string, unknown>;
  };
  getAlarm: () => Promise<number | null>;
  setAlarm: (_ts: number) => Promise<void>;
} {
  let depth = 0;
  const kvStore = new Map<string, unknown>();
  return {
    kv: {
      get: (key: string) => kvStore.get(key),
      put: (key: string, value: unknown) => {
        kvStore.set(key, value);
      },
      delete: (key: string) => kvStore.delete(key),
      list: () => new Map(kvStore),
    },
    getAlarm: async () => null,
    setAlarm: async () => {},
    sql: {
      exec<T extends Record<string, unknown> = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ) {
        const trimmed = query.trim();
        const withoutTrailing = trimmed.replace(/;\s*$/, '');
        if (bindings.length === 0 && withoutTrailing.includes(';')) {
          db.exec(query);
          const empty: T[] = [];
          return {
            toArray: () => empty,
            [Symbol.iterator]: () => empty[Symbol.iterator](),
            rowsWritten: 0,
          };
        }

        const stmt = db.prepare(withoutTrailing);
        const isReader =
          /^\s*(SELECT|EXPLAIN|WITH)\b/i.test(withoutTrailing) ||
          (/^\s*PRAGMA\b/i.test(withoutTrailing) && !withoutTrailing.includes('='));
        if (isReader) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as unknown as T[];
          return {
            toArray: () => rows,
            [Symbol.iterator]: () => rows[Symbol.iterator](),
            rowsWritten: 0,
          };
        }
        const info = stmt.run(...(bindings as SQLInputValue[]));
        const empty: T[] = [];
        return {
          toArray: () => empty,
          [Symbol.iterator]: () => empty[Symbol.iterator](),
          rowsWritten: Number(info.changes),
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      const level = depth++;
      if (level === 0) db.exec('BEGIN IMMEDIATE');
      else db.exec(`SAVEPOINT sp_${level}`);
      try {
        const res = closure();
        if (level === 0) db.exec('COMMIT');
        else db.exec(`RELEASE SAVEPOINT sp_${level}`);
        return res;
      } catch (err) {
        try {
          if (level === 0) db.exec('ROLLBACK');
          else db.exec(`ROLLBACK TO SAVEPOINT sp_${level}; RELEASE SAVEPOINT sp_${level}`);
        } catch {
          // Ignore rollback failure
        }
        throw err;
      } finally {
        depth--;
      }
    },
  };
}

describe('OAuth 2.1 + Standard Webhooks + ChatGPT/Dot Events Push', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupOAuthHttpServer() {
    const hub = new EventHub({ allowPrivateWebhooks: true });
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    cleanups.push(() => store.close());
    const driver = store.getDriver();

    const airtable = new AirtableEngine(store, hub);
    const authStore = new AuthStore(driver);

    const apiToken = `root_${randomBytes(16).toString('hex')}`;
    const httpHandle = await startHttpServer({
      store,
      hub,
      airtable,
      authStore,
      apiToken,
      port: 0,
      host: '127.0.0.1',
    });
    cleanups.push(() => httpHandle.close());

    const baseUrl = `http://127.0.0.1:${httpHandle.port}`;
    return { driver, store, hub, airtable, authStore, apiToken, httpHandle, baseUrl };
  }

  it('asigna un ID por conexión OAuth y lo conserva al renovar aunque usuario y cliente coincidan', async () => {
    const { authStore, baseUrl, httpHandle } = await setupOAuthHttpServer();
    const username = 'shared-account';
    const password = 'SyntheticTestPassword-1';
    authStore.createUser({ name: username, role: 'read_only', password, createdBy: 'test' });
    const redirectUri = 'http://127.0.0.1:32123/callback';
    const registered = await fetch(baseUrl + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'desktop', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = await registered.json() as { client_id: string };

    const tokenRequest = (body: Record<string, string>) => fetch(baseUrl + '/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, resource: httpHandle.mcpUrl, ...body }),
    });
    const getTokens = async (res: Response) => {
      expect(res.status).toBe(200);
      return res.json() as Promise<{ access_token: string; refresh_token: string }>;
    };

    async function authorize() {
      const { challenge, verifier } = pkcePair();
      const query = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', resource: httpHandle.mcpUrl,
      });
      const consent = await fetch(baseUrl + '/oauth/authorize?' + query);
      expect(consent.status).toBe(200);
      const approved = await fetch(baseUrl + '/oauth/authorize', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ pending_id: extractPendingId(await consent.text()), username, password }),
      });
      expect(approved.status).toBe(303);
      const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
      return getTokens(await tokenRequest({
        grant_type: 'authorization_code', redirect_uri: redirectUri, code, code_verifier: verifier,
      }));
    }

    async function whoami(token: string) {
      const client = new Client({ name: 'desktop', version: '1.0.0' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }));
        const res = await client.callTool({ name: 'auth_whoami', arguments: {} });
        expect(res.isError).not.toBe(true);
        return (res.structuredContent as { principal: { id: string; deviceId: string } }).principal;
      } finally {
        await client.close();
      }
    }

    const [first, second] = await Promise.all([authorize(), authorize()]);
    const [a, b] = await Promise.all([whoami(first.access_token), whoami(second.access_token)]);
    expect(a.id).toBe(b.id);
    expect(a.deviceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(b.deviceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(a.deviceId).not.toBe(b.deviceId);
    const refreshed = await getTokens(await tokenRequest({
      grant_type: 'refresh_token', refresh_token: first.refresh_token,
    }));
    expect((await whoami(refreshed.access_token)).deviceId).toBe(a.deviceId);
    expect((await tokenRequest({
      grant_type: 'refresh_token', refresh_token: first.refresh_token,
    })).status).toBe(400);
  });

  it('migra tokens anteriores sin invalidarlos y asigna su ID en la renovación', async () => {
    const { driver, authStore, httpHandle } = await setupOAuthHttpServer();
    const { user } = authStore.createUser({ name: 'legacy', role: 'read_only', createdBy: 'test' });
    driver.exec('ALTER TABLE "_mcp_oauth_tokens" DROP COLUMN "device_id"');
    const now = Math.floor(Date.now() / 1000);
    const resource = httpHandle.mcpUrl;
    const clientId = 'legacy-client';
    const accessToken = OAUTH_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const refreshToken = 'mcp_or_' + randomBytes(32).toString('base64url');
    for (const [kind, raw] of [['access', accessToken], ['refresh', refreshToken]]) {
      driver.run(
        `INSERT INTO "_mcp_oauth_tokens"
          (token_hash, token_kind, client_id, resource, scope, principal_type, user_id, expires_at, created_at)
          VALUES (?, ?, ?, ?, 'mcp:full', 'user', ?, ?, ?)`,
        createHash('sha256').update(raw).digest('hex'), kind, clientId, resource, user.id, now + 300, now,
      );
    }
    const oauth = new OAuthStore(driver);
    expect(oauth.authenticateAccessToken(accessToken, authStore, undefined, resource))
      .toMatchObject({ id: user.id });
    const renewed = oauth.exchangeRefreshToken({ clientId, refreshToken, expectedResource: resource, authStore });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) throw new Error(renewed.description);
    const auth = new OAuthStore(driver); // migration is idempotent; ID does not live in process memory.
    const principal = auth.authenticateAccessToken(renewed.tokens.access_token, authStore, undefined, resource);
    expect(principal?.deviceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(auth.authenticateAccessToken(renewed.tokens.access_token, authStore, undefined, resource + '/other'))
      .toBeNull();
  });

  it('completa flujo OAuth 2.1 PKCE S256 + DCR + Standard Webhooks challenge/delivery + identity unsubscribe + revocación', async () => {
    const { authStore, apiToken, httpHandle, baseUrl } = await setupOAuthHttpServer();
    const webhookSecret = `whsec_${randomBytes(32).toString('base64')}`;

    const alicePassword = `Pass_${randomBytes(8).toString('hex')}!`;
    const alice = authStore.createUser({
      name: 'alice',
      role: 'admin',
      password: alicePassword,
      createdBy: 'root-admin',
    });

    // Local webhook receiver with toggleable bad-challenge mode
    let failNextChallenge = true;
    const verificationRequests: Array<{
      headers: Record<string, string | string[] | undefined>;
      body: Record<string, unknown>;
    }> = [];
    const deliveredEvents: Array<{
      headers: Record<string, string | string[] | undefined>;
      rawBody: string;
      parsed: {
        eventId: string;
        name: string;
        timestamp: string;
        data: { table: string; operation: string; after?: Record<string, unknown> };
        cursor: string;
      };
    }> = [];

    const webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        if (parsed.type === 'verification') {
          verificationRequests.push({ headers: req.headers, body: parsed });
          const challenge = String(parsed.challenge ?? '');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              challenge: failNextChallenge ? 'wrong_challenge_value' : challenge,
            }),
          );
          failNextChallenge = false;
          return;
        }
        deliveredEvents.push({
          headers: req.headers,
          rawBody,
          parsed: parsed as (typeof deliveredEvents)[number]['parsed'],
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => webhookServer.close(() => resolve())));
    const whAddr = webhookServer.address();
    const whPort = typeof whAddr === 'object' && whAddr ? whAddr.port : 0;
    const webhookUrl = `http://127.0.0.1:${whPort}/dot-hook`;

    // 1. Unauthenticated POST /mcp -> 401 with RFC 9728 WWW-Authenticate
    const unauthMcp = await fetch(httpHandle.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
    );

    // 2. OAuth metadata discovery
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(prm.resource).toBe(`${baseUrl}/mcp`);
    expect(prm.authorization_servers).toEqual([baseUrl]);

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      revocation_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.authorization_endpoint).toBe(`${baseUrl}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${baseUrl}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${baseUrl}/oauth/register`);
    expect(asMeta.revocation_endpoint).toBe(`${baseUrl}/oauth/revoke`);
    expect(asMeta.code_challenge_methods_supported).toContain('S256');

    // 3. Dynamic Client Registration: reject untrusted redirect_uri, accept ChatGPT redirect_uri
    const badReg = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Evil Client',
        redirect_uris: ['https://evil.example.com/callback'],
      }),
    });
    expect(badReg.status).toBe(400);

    const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const goodReg = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Dot Test',
        redirect_uris: [chatgptRedirect],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(goodReg.status).toBe(201);
    const clientReg = (await goodReg.json()) as { client_id: string };
    expect(clientReg.client_id).toBeTruthy();

    // 4. GET /oauth/authorize -> HTML consent form; invalid credentials -> 403; valid user -> 303 redirect
    const pkce1 = pkcePair();
    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', clientReg.client_id);
    authorizeUrl.searchParams.set('redirect_uri', chatgptRedirect);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', pkce1.challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('resource', `${baseUrl}/mcp/`); // trailing slash normalized
    authorizeUrl.searchParams.set('state', 'st_alice_1');

    const consentRes = await fetch(authorizeUrl);
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain('Autorizar AgentBase');
    const pendingId1 = extractPendingId(consentHtml);

    const badLoginRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: pendingId1,
        username: 'alice',
        password: 'wrong-password',
      }),
    });
    expect(badLoginRes.status).toBe(403);
    const retryPendingId = extractPendingId(await badLoginRes.text());

    const goodLoginRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: retryPendingId,
        username: 'alice',
        password: alicePassword,
      }),
    });
    expect(goodLoginRes.status).toBe(303);
    const callbackLoc = new URL(goodLoginRes.headers.get('location')!);
    expect(callbackLoc.origin + callbackLoc.pathname).toBe(chatgptRedirect);
    expect(callbackLoc.searchParams.get('state')).toBe('st_alice_1');
    const authCode = callbackLoc.searchParams.get('code')!;
    expect(authCode).toBeTruthy();

    // 5. POST /oauth/token -> wrong PKCE verifier fails (re-issue code after single-use consumption)
    const badTokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientReg.client_id,
        redirect_uri: chatgptRedirect,
        code: authCode,
        code_verifier: 'wrong_verifier_00000000000000000000000000000000000',
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(badTokenRes.status).toBe(400);

    // Issue fresh code for valid PKCE exchange
    const pkce2 = pkcePair();
    authorizeUrl.searchParams.set('code_challenge', pkce2.challenge);
    authorizeUrl.searchParams.set('state', 'st_alice_2');
    const consent2 = await fetch(authorizeUrl);
    const pendingId2 = extractPendingId(await consent2.text());
    const redirect2 = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: pendingId2,
        username: 'alice',
        password: alicePassword,
      }),
    });
    const authCode2 = new URL(redirect2.headers.get('location')!).searchParams.get('code')!;

    const goodTokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientReg.client_id,
        redirect_uri: chatgptRedirect,
        code: authCode2,
        code_verifier: pkce2.verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(goodTokenRes.status).toBe(200);
    const tokenPayload = (await goodTokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(tokenPayload.access_token.startsWith(OAUTH_TOKEN_PREFIX)).toBe(true);
    expect(tokenPayload.refresh_token.startsWith('mcp_or_')).toBe(true);
    expect(tokenPayload.expires_in).toBe(3600);

    // 6. Connect MCP Client with Bearer mcp_oa_...
    const client = new Client({ name: 'dot-oauth-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(httpHandle.mcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${tokenPayload.access_token}`,
        },
      },
    });
    await client.connect(transport);
    cleanups.push(() => client.close());

    const whoamiRes = await client.callTool({ name: 'auth_whoami', arguments: {} });
    const whoamiText = (whoamiRes.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(whoamiText)).toMatchObject({
      principal: {
        name: 'alice',
        role: 'admin',
        isRootAdmin: false,
      },
    });

    // Helper for 2026-07-28 custom events/* calls using OAuth access_token
    const eventsRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await fetch(httpHandle.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${tokenPayload.access_token}`,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'dot-events', version: '1.0.0' },
            },
            ...params,
          },
        }),
      });
      return {
        status: res.status,
        body: (await res.json()) as {
          result?: Record<string, unknown>;
          error?: { code: number; message: string };
        },
      };
    };

    const listRes = await eventsRpc('events/list', {}, 10);
    expect(listRes.status).toBe(200);
    const eventsCatalog = listRes.body.result!.events as Array<{
      name: string;
      delivery: string[];
    }>;
    expect(eventsCatalog.find((e) => e.name === 'sqlite.record.created')?.delivery).toEqual([
      'webhook',
    ]);

    // Create base + table for baseId-scoped subscription test
    const createBaseRes = await client.callTool({
      name: 'at_create_base',
      arguments: { id: 'crm', name: 'CRM' },
    });
    expect(createBaseRes.isError).toBeFalsy();
    const createTableRes = await client.callTool({
      name: 'at_create_table',
      arguments: {
        baseId: 'crm',
        slug: 'leads',
        fields: [{ name: 'Name', type: 'text', required: true }],
      },
    });
    expect(createTableRes.isError).toBeFalsy();

    // 6a. First events/subscribe attempt fails verification (wrong challenge echoed)
    const subscribeParams = {
      name: 'sqlite.record.created',
      arguments: { baseId: 'crm', table: 'leads' },
      delivery: { mode: 'webhook', url: webhookUrl, secret: webhookSecret },
      cursor: null,
      ttlMs: null,
    };
    const subFailRes = await eventsRpc('events/subscribe', subscribeParams, 11);
    expect(subFailRes.body.error).toBeDefined();
    expect(subFailRes.body.error?.message).toContain('challenge');
    expect(verificationRequests.length).toBe(1);

    // 6b. Second events/subscribe succeeds with signed verification challenge
    const subOkRes = await eventsRpc('events/subscribe', subscribeParams, 12);
    expect(subOkRes.body.result).toBeDefined();
    const subId = String(subOkRes.body.result!.id);
    expect(subId.startsWith('sub_')).toBe(true);
    expect(verificationRequests.length).toBe(2);

    const lastVerify = verificationRequests[1];
    expect(lastVerify.headers['x-mcp-subscription-id']).toBe(subId);
    const verifyMsgId = String(lastVerify.headers['webhook-id']);
    const verifyTs = Number(lastVerify.headers['webhook-timestamp']);
    expect(lastVerify.headers['webhook-signature']).toBe(
      signStandardWebhook(
        webhookSecret,
        verifyMsgId,
        verifyTs,
        JSON.stringify(lastVerify.body),
      ),
    );

    // 6c. Insert record -> Standard Webhooks delivery arrives & signature matches
    const rec1Res = await client.callTool({
      name: 'at_create_record',
      arguments: { baseId: 'crm', table: 'leads', data: { Name: 'Ada Lovelace' } },
    });
    expect(rec1Res.isError).toBeFalsy();

    await viWaitFor(() => expect(deliveredEvents.length).toBe(1));
    const delivered = deliveredEvents[0];
    expect(delivered.headers['x-mcp-subscription-id']).toBe(subId);
    const msgId = String(delivered.headers['webhook-id']);
    const ts = Number(delivered.headers['webhook-timestamp']);
    expect(delivered.headers['webhook-signature']).toBe(
      signStandardWebhook(webhookSecret, msgId, ts, delivered.rawBody),
    );
    expect(delivered.parsed.name).toBe('sqlite.record.created');
    expect(delivered.parsed.data.table).toBe('crm__leads');
    expect(delivered.parsed.data.after?.Name).toBe('Ada Lovelace');

    // 6d. Identity-based events/unsubscribe stops subsequent deliveries
    const unsubRes = await eventsRpc(
      'events/unsubscribe',
      {
        name: 'sqlite.record.created',
        arguments: { baseId: 'crm', table: 'leads' },
        delivery: { mode: 'webhook', url: webhookUrl },
      },
      13,
    );
    expect(unsubRes.status).toBe(200);

    const rec2Res = await client.callTool({
      name: 'at_create_record',
      arguments: { baseId: 'crm', table: 'leads', data: { Name: 'Grace Hopper' } },
    });
    expect(rec2Res.isError).toBeFalsy();
    await new Promise((r) => setTimeout(r, 150));
    expect(deliveredEvents.length).toBe(1);

    // 7. Refresh token rotation -> user disable invalidates OAuth tokens -> revoke root token
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientReg.client_id,
        refresh_token: tokenPayload.refresh_token,
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(rotated.access_token).not.toBe(tokenPayload.access_token);

    authStore.updateUser(alice.user.id, { enabled: false });

    const disabledAccessCheck = await fetch(httpHandle.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rotated.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'ping' }),
    });
    expect(disabledAccessCheck.status).toBe(401);

    const disabledRefreshCheck = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientReg.client_id,
        refresh_token: rotated.refresh_token,
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(disabledRefreshCheck.status).toBe(400);

    // Root token OAuth flow + /oauth/revoke
    const pkceRoot = pkcePair();
    authorizeUrl.searchParams.set('code_challenge', pkceRoot.challenge);
    authorizeUrl.searchParams.set('state', 'st_root');
    const rootConsent = await fetch(authorizeUrl);
    const rootPendingId = extractPendingId(await rootConsent.text());
    const rootRedirect = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        pending_id: rootPendingId,
        token: apiToken,
      }),
    });
    expect(rootRedirect.status).toBe(303);
    const rootCode = new URL(rootRedirect.headers.get('location')!).searchParams.get('code')!;
    const rootTokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientReg.client_id,
        redirect_uri: chatgptRedirect,
        code: rootCode,
        code_verifier: pkceRoot.verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    expect(rootTokRes.status).toBe(200);
    const rootTokens = (await rootTokRes.json()) as { access_token: string };

    const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientReg.client_id,
        token: rootTokens.access_token,
      }),
    });
    expect(revokeRes.status).toBe(200);

    const revokedMcpCheck = await fetch(httpHandle.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rootTokens.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping' }),
    });
    expect(revokedMcpCheck.status).toBe(401);
  });

  it('Worker expone metadata OAuth con prefijo /w/<ws> y no provisiona DO vacío con mcp_oa_ forjado', async () => {
    const workspaces = new Map<string, { db: DatabaseSync; agent: AirtableMcpAgent }>();
    const env: Env = {
      MCP_API_TOKEN: 'worker-oauth-secret',
      ALLOWED_HOSTNAMES: 'worker.example.com',
      AIRTABLE_MCP: {
        idFromName(name: string) {
          return { name, toString: () => name } as unknown as DurableObjectId;
        },
        get(id: DurableObjectId) {
          const name = (id as unknown as { name: string }).name;
          let entry = workspaces.get(name);
          if (!entry) {
            const db = new DatabaseSync(':memory:');
            cleanups.push(() => db.close());
            const ctx = {
              id,
              storage: createSqliteBackedDoStorage(db),
              waitUntil: () => {},
              blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
            } as unknown as DurableObjectState;
            entry = { db, agent: new AirtableMcpAgent(ctx, env) };
            workspaces.set(name, entry);
          }
          return {
            __unsafe_ensureInitialized: async () => {},
            fetch: (req: Request) => entry!.agent.onRequest(req),
          } as unknown as DurableObjectStub<AirtableMcpAgent>;
        },
      } as unknown as DurableObjectNamespace<AirtableMcpAgent>,
    };

    const wsPrmRes = await worker.fetch(
      new Request('https://worker.example.com/.well-known/oauth-protected-resource/w/alpha/mcp'),
      env,
    );
    expect(wsPrmRes.status).toBe(200);
    const wsPrm = (await wsPrmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(wsPrm.resource).toBe('https://worker.example.com/w/alpha/mcp');
    expect(wsPrm.authorization_servers).toEqual(['https://worker.example.com/w/alpha']);

    const wsAsRes = await worker.fetch(
      new Request('https://worker.example.com/.well-known/oauth-authorization-server/w/alpha'),
      env,
    );
    expect(wsAsRes.status).toBe(200);
    const wsAs = (await wsAsRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    expect(wsAs.issuer).toBe('https://worker.example.com/w/alpha');
    expect(wsAs.authorization_endpoint).toBe('https://worker.example.com/w/alpha/oauth/authorize');
    expect(wsAs.token_endpoint).toBe('https://worker.example.com/w/alpha/oauth/token');
    expect(wsAs.registration_endpoint).toBe('https://worker.example.com/w/alpha/oauth/register');

    const forgedRes = await worker.fetch(
      new Request('https://worker.example.com/w/ghost-oauth/health', {
        headers: { Authorization: 'Bearer mcp_oa_forged_token_123' },
      }),
      env,
    );
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://worker.example.com/.well-known/oauth-protected-resource/w/ghost-oauth/mcp"',
    );
    const ghostTables = workspaces
      .get('ghost-oauth')!
      .db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_mcp_oauth_tokens'`)
      .all();
    expect(ghostTables.length).toBe(0);
  });
});

async function viWaitFor(fn: () => void, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (true) {
    try {
      fn();
      return;
    } catch (err) {
      if (Date.now() - start >= timeoutMs) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
