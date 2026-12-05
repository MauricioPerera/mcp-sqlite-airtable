import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SqlDriver } from '../db/sqlDriver.js';
import type { AuthStore } from './authStore.js';
import { ROOT_ADMIN_PRINCIPAL, type AuthPrincipal } from './authTypes.js';

export const OAUTH_TOKEN_PREFIX = 'mcp_oa_';
export const OAUTH_DEFAULT_SCOPE = 'mcp:full';

const PENDING_TTL_SECONDS = 300;
const CODE_TTL_SECONDS = 300;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_OAUTH_BODY_BYTES = 16_384;

export interface RegisteredOAuthClient {
  client_id: string;
  client_id_issued_at: number;
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post';
  scope?: string;
}

export interface OAuthRouterDeps {
  oauthStore: OAuthStore;
  authStore: AuthStore;
  origin: string;
  workspacePrefix?: string;
  verifyRootToken?: (token: string) => boolean | Promise<boolean>;
  getRootSecretFingerprint?: () => string | undefined;
  allowUnauthenticatedDev?: boolean;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function randomBase64Url(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Validates allowed OAuth redirect URIs for ChatGPT/Dot, Claude, and localhost dev clients.
 */
export function isAllowedOAuthRedirectUri(uri: string): boolean {
  if (/^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,200})$/.test(uri)) {
    return true;
  }
  if (
    uri === 'https://claude.ai/api/mcp/auth_callback' ||
    uri === 'https://claude.com/api/mcp/auth_callback'
  ) {
    return true;
  }
  try {
    const parsed = new URL(uri);
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Persistent SQLite store for OAuth 2.1 clients, pending consents, PKCE codes, and tokens.
 */
export class OAuthStore {
  constructor(private readonly driver: SqlDriver) {
    this.initSchema();
  }

  private initSchema(): void {
    this.driver.exec(`
      CREATE TABLE IF NOT EXISTS "_mcp_oauth_clients" (
        "client_id" TEXT PRIMARY KEY,
        "resource" TEXT NOT NULL,
        "client_secret_hash" TEXT,
        "metadata_json" TEXT NOT NULL,
        "created_at" INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_oauth_pending" (
        "pending_id" TEXT PRIMARY KEY,
        "client_id" TEXT NOT NULL,
        "redirect_uri" TEXT NOT NULL,
        "resource" TEXT NOT NULL,
        "scope" TEXT NOT NULL,
        "code_challenge" TEXT NOT NULL,
        "state" TEXT,
        "expires_at" INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_oauth_codes" (
        "code_hash" TEXT PRIMARY KEY,
        "client_id" TEXT NOT NULL,
        "redirect_uri" TEXT NOT NULL,
        "resource" TEXT NOT NULL,
        "scope" TEXT NOT NULL,
        "code_challenge" TEXT NOT NULL,
        "principal_type" TEXT NOT NULL,
        "user_id" TEXT,
        "secret_fp" TEXT,
        "expires_at" INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS "_mcp_oauth_tokens" (
        "token_hash" TEXT PRIMARY KEY,
        "token_kind" TEXT NOT NULL,
        "client_id" TEXT NOT NULL,
        "resource" TEXT NOT NULL,
        "scope" TEXT NOT NULL,
        "principal_type" TEXT NOT NULL,
        "user_id" TEXT,
        "secret_fp" TEXT,
        "expires_at" INTEGER NOT NULL,
        "created_at" INTEGER NOT NULL,
        "device_id" TEXT
      );

      CREATE INDEX IF NOT EXISTS "_idx_mcp_oauth_tokens_user"
        ON "_mcp_oauth_tokens" ("user_id");
    `);
    // Existing installations keep all tokens. Legacy refresh tokens acquire an ID on renewal.
    this.driver.transaction(() => {
      const columns = this.driver.all<{ name: string }>('PRAGMA table_info("_mcp_oauth_tokens")');
      if (!columns.some(({ name }) => name === 'device_id')) {
        this.driver.exec('ALTER TABLE "_mcp_oauth_tokens" ADD COLUMN "device_id" TEXT');
      }
    });
  }

  private pruneExpired(): void {
    const now = nowSeconds();
    this.driver.run(`DELETE FROM "_mcp_oauth_pending" WHERE "expires_at" <= ?`, now);
    this.driver.run(`DELETE FROM "_mcp_oauth_codes" WHERE "expires_at" <= ?`, now);
    this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "expires_at" <= ?`, now);
  }

  registerClient(
    resource: string,
    metadata: Record<string, unknown>,
  ): { ok: true; client: RegisteredOAuthClient } | { ok: false; error: string; description: string } {
    const rawUris = metadata.redirect_uris;
    if (
      !Array.isArray(rawUris) ||
      rawUris.length === 0 ||
      rawUris.length > 10 ||
      !rawUris.every((u) => typeof u === 'string' && isAllowedOAuthRedirectUri(u))
    ) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        description:
          'Todas las redirect_uris deben corresponder a ChatGPT (https://chatgpt.com/...), Claude o loopback local.',
      };
    }

    const rawMethod = metadata.token_endpoint_auth_method;
    const authMethod =
      rawMethod === undefined || rawMethod === 'none' || rawMethod === 'client_secret_post'
        ? (rawMethod ?? 'none')
        : null;
    if (!authMethod) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: 'token_endpoint_auth_method debe ser "none" o "client_secret_post".',
      };
    }

    const clientId = randomBase64Url(24);
    const issuedAt = nowSeconds();
    const clientSecret = authMethod === 'client_secret_post' ? randomBase64Url(32) : undefined;
    const stored: RegisteredOAuthClient = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      ...(typeof metadata.client_name === 'string' && metadata.client_name.trim()
        ? { client_name: metadata.client_name.trim().slice(0, 120) }
        : {}),
      redirect_uris: rawUris as string[],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: OAUTH_DEFAULT_SCOPE,
    };

    const persistedMetadata: Record<string, unknown> = { ...stored };
    delete persistedMetadata.client_secret;

    this.driver.run(
      `INSERT INTO "_mcp_oauth_clients" ("client_id", "resource", "client_secret_hash", "metadata_json", "created_at")
       VALUES (?, ?, ?, ?, ?)`,
      clientId,
      resource,
      clientSecret ? sha256Hex(clientSecret) : null,
      JSON.stringify(persistedMetadata),
      issuedAt,
    );

    return { ok: true, client: stored };
  }

  getClient(
    clientId: string,
    resource: string,
  ): { metadata: RegisteredOAuthClient; clientSecretHash: string | null } | null {
    const row = this.driver.get<{ metadata_json: string; client_secret_hash: string | null }>(
      `SELECT "metadata_json", "client_secret_hash"
       FROM "_mcp_oauth_clients"
       WHERE "client_id" = ? AND "resource" = ?`,
      clientId,
      resource,
    );
    if (!row) return null;
    return {
      metadata: JSON.parse(row.metadata_json) as RegisteredOAuthClient,
      clientSecretHash: row.client_secret_hash,
    };
  }

  createPendingAuthorization(params: {
    clientId: string;
    redirectUri: string;
    resource: string;
    scope: string;
    codeChallenge: string;
    state?: string;
  }): string {
    this.pruneExpired();
    const pendingId = randomBase64Url(24);
    this.driver.run(
      `INSERT INTO "_mcp_oauth_pending"
       ("pending_id", "client_id", "redirect_uri", "resource", "scope", "code_challenge", "state", "expires_at")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      pendingId,
      params.clientId,
      params.redirectUri,
      params.resource,
      params.scope,
      params.codeChallenge,
      params.state ?? null,
      nowSeconds() + PENDING_TTL_SECONDS,
    );
    return pendingId;
  }

  consumePendingAuthorization(pendingId: string): {
    clientId: string;
    redirectUri: string;
    resource: string;
    scope: string;
    codeChallenge: string;
    state?: string;
  } | null {
    const row = this.driver.get<{
      client_id: string;
      redirect_uri: string;
      resource: string;
      scope: string;
      code_challenge: string;
      state: string | null;
      expires_at: number;
    }>(
      `SELECT * FROM "_mcp_oauth_pending" WHERE "pending_id" = ?`,
      pendingId,
    );
    this.driver.run(`DELETE FROM "_mcp_oauth_pending" WHERE "pending_id" = ?`, pendingId);
    if (!row || Number(row.expires_at) <= nowSeconds()) {
      return null;
    }
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      resource: row.resource,
      scope: row.scope,
      codeChallenge: row.code_challenge,
      state: row.state ?? undefined,
    };
  }

  issueAuthorizationCode(params: {
    clientId: string;
    redirectUri: string;
    resource: string;
    scope: string;
    codeChallenge: string;
    principalType: 'root' | 'user';
    userId?: string;
    secretFp?: string;
  }): string {
    const code = randomBase64Url(32);
    this.driver.run(
      `INSERT INTO "_mcp_oauth_codes"
       ("code_hash", "client_id", "redirect_uri", "resource", "scope", "code_challenge", "principal_type", "user_id", "secret_fp", "expires_at")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sha256Hex(code),
      params.clientId,
      params.redirectUri,
      params.resource,
      params.scope,
      params.codeChallenge,
      params.principalType,
      params.userId ?? null,
      params.secretFp ?? null,
      nowSeconds() + CODE_TTL_SECONDS,
    );
    return code;
  }

  private issueTokenPair(params: {
    clientId: string;
    resource: string;
    scope: string;
    principalType: 'root' | 'user';
    userId?: string;
    secretFp?: string;
    deviceId?: string;
  }) {
    const now = nowSeconds();
    const deviceId = params.deviceId ?? randomUUID();
    const accessToken = `${OAUTH_TOKEN_PREFIX}${randomBase64Url(32)}`;
    const refreshToken = `mcp_or_${randomBase64Url(32)}`;

    this.driver.run(
      `INSERT INTO "_mcp_oauth_tokens"
       ("token_hash", "token_kind", "client_id", "resource", "scope", "principal_type", "user_id", "secret_fp", "expires_at", "created_at", "device_id")
       VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sha256Hex(accessToken),
      params.clientId,
      params.resource,
      params.scope,
      params.principalType,
      params.userId ?? null,
      params.secretFp ?? null,
      now + ACCESS_TOKEN_TTL_SECONDS,
      now,
      deviceId,
    );

    this.driver.run(
      `INSERT INTO "_mcp_oauth_tokens"
       ("token_hash", "token_kind", "client_id", "resource", "scope", "principal_type", "user_id", "secret_fp", "expires_at", "created_at", "device_id")
       VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sha256Hex(refreshToken),
      params.clientId,
      params.resource,
      params.scope,
      params.principalType,
      params.userId ?? null,
      params.secretFp ?? null,
      now + REFRESH_TOKEN_TTL_SECONDS,
      now,
      deviceId,
    );

    return {
      access_token: accessToken,
      token_type: 'Bearer' as const,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  exchangeAuthorizationCode(params: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
    expectedResource: string;
    authStore: AuthStore;
    expectedRootSecretFp?: string;
  }) {
    this.pruneExpired();
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(params.codeVerifier)) {
      return { ok: false as const, error: 'invalid_grant', description: 'code_verifier PKCE inválido.' };
    }
    const codeHash = sha256Hex(params.code);
    const row = this.driver.get<{
      client_id: string;
      redirect_uri: string;
      resource: string;
      scope: string;
      code_challenge: string;
      principal_type: 'root' | 'user';
      user_id: string | null;
      secret_fp: string | null;
      expires_at: number;
    }>(`SELECT * FROM "_mcp_oauth_codes" WHERE "code_hash" = ?`, codeHash);

    this.driver.run(`DELETE FROM "_mcp_oauth_codes" WHERE "code_hash" = ?`, codeHash);

    if (!row || Number(row.expires_at) <= nowSeconds()) {
      return { ok: false as const, error: 'invalid_grant', description: 'Código inválido o expirado.' };
    }
    if (
      row.client_id !== params.clientId ||
      row.redirect_uri !== params.redirectUri ||
      normalizeResourceUri(row.resource) !== normalizeResourceUri(params.expectedResource) ||
      (params.resource &&
        normalizeResourceUri(params.resource) !== normalizeResourceUri(params.expectedResource))
    ) {
      return { ok: false as const, error: 'invalid_grant', description: 'Cliente, redirección o recurso inválido.' };
    }

    const computedChallenge = createHash('sha256')
      .update(params.codeVerifier, 'ascii')
      .digest('base64url');
    if (!constantTimeEquals(computedChallenge, row.code_challenge)) {
      return { ok: false as const, error: 'invalid_grant', description: 'Verificación PKCE S256 fallida.' };
    }

    if (row.principal_type === 'root') {
      if (params.expectedRootSecretFp && row.secret_fp !== params.expectedRootSecretFp) {
        return { ok: false as const, error: 'invalid_grant', description: 'Credencial raíz rotada.' };
      }
    } else if (row.user_id && !params.authStore.getPrincipalById(row.user_id)) {
      return { ok: false as const, error: 'invalid_grant', description: 'Usuario deshabilitado o inexistente.' };
    }

    return {
      ok: true as const,
      tokens: this.issueTokenPair({
        clientId: row.client_id,
        resource: row.resource,
        scope: row.scope,
        principalType: row.principal_type,
        userId: row.user_id ?? undefined,
        secretFp: row.secret_fp ?? undefined,
      }),
    };
  }

  exchangeRefreshToken(params: {
    clientId: string;
    refreshToken: string;
    resource?: string;
    expectedResource: string;
    scope?: string;
    authStore: AuthStore;
    expectedRootSecretFp?: string;
  }) {
    this.pruneExpired();
    const tokenHash = sha256Hex(params.refreshToken);
    const row = this.driver.get<{
      token_kind: string;
      client_id: string;
      resource: string;
      scope: string;
      principal_type: 'root' | 'user';
      user_id: string | null;
      secret_fp: string | null;
      expires_at: number;
      device_id: string | null;
    }>(`SELECT * FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);

    if (!row || row.token_kind !== 'refresh' || Number(row.expires_at) <= nowSeconds()) {
      return { ok: false as const, error: 'invalid_grant', description: 'Refresh token inválido o expirado.' };
    }
    if (
      row.client_id !== params.clientId ||
      normalizeResourceUri(row.resource) !== normalizeResourceUri(params.expectedResource) ||
      (params.resource &&
        normalizeResourceUri(params.resource) !== normalizeResourceUri(params.expectedResource))
    ) {
      return { ok: false as const, error: 'invalid_grant', description: 'Refresh token no corresponde al cliente o recurso.' };
    }
    if (params.scope && !parseScopes(params.scope).every((s) => s === OAUTH_DEFAULT_SCOPE)) {
      return { ok: false as const, error: 'invalid_scope', description: `El único alcance soportado es ${OAUTH_DEFAULT_SCOPE}.` };
    }

    if (row.principal_type === 'root') {
      if (params.expectedRootSecretFp && row.secret_fp !== params.expectedRootSecretFp) {
        this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);
        return { ok: false as const, error: 'invalid_grant', description: 'Token raíz rotado.' };
      }
    } else if (row.user_id && !params.authStore.getPrincipalById(row.user_id)) {
      this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);
      return { ok: false as const, error: 'invalid_grant', description: 'Usuario revocado o expirado.' };
    }

    return this.driver.transaction(() => {
      const { changes } = this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);
      if (changes !== 1) {
        return { ok: false as const, error: 'invalid_grant', description: 'Refresh token ya utilizado.' };
      }
      return {
        ok: true as const,
        tokens: this.issueTokenPair({
          clientId: row.client_id,
          resource: row.resource,
          scope: row.scope,
          principalType: row.principal_type,
          userId: row.user_id ?? undefined,
          secretFp: row.secret_fp ?? undefined,
          deviceId: row.device_id ?? undefined,
        }),
      };
    });
  }

  authenticateAccessToken(
    rawToken: string,
    authStore: AuthStore,
    expectedRootSecretFp?: string,
    expectedResource?: string,
  ): AuthPrincipal | null {
    if (!rawToken.startsWith(OAUTH_TOKEN_PREFIX)) {
      return null;
    }
    const tokenHash = sha256Hex(rawToken);
    const row = this.driver.get<{
      token_kind: string;
      resource: string;
      principal_type: 'root' | 'user';
      user_id: string | null;
      secret_fp: string | null;
      expires_at: number;
      device_id: string | null;
    }>(`SELECT * FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);

    if (!row || row.token_kind !== 'access' || Number(row.expires_at) <= nowSeconds()) {
      return null;
    }
    if (expectedResource && row.resource !== expectedResource) {
      return null;
    }
    if (row.principal_type === 'root') {
      if (expectedRootSecretFp && row.secret_fp !== expectedRootSecretFp) {
        return null;
      }
      return row.device_id ? { ...ROOT_ADMIN_PRINCIPAL, deviceId: row.device_id } : ROOT_ADMIN_PRINCIPAL;
    }
    if (!row.user_id) return null;
    const principal = authStore.getPrincipalById(row.user_id);
    return principal && row.device_id ? { ...principal, deviceId: row.device_id } : principal;
  }

  revokeToken(rawToken: string, clientId?: string): void {
    const tokenHash = sha256Hex(rawToken);
    if (clientId) {
      this.driver.run(
        `DELETE FROM "_mcp_oauth_tokens" WHERE "token_hash" = ? AND "client_id" = ?`,
        tokenHash,
        clientId,
      );
    } else {
      this.driver.run(`DELETE FROM "_mcp_oauth_tokens" WHERE "token_hash" = ?`, tokenHash);
    }
  }
}

function normalizeResourceUri(uri: string): string {
  return uri.replace(/\/+$/, '');
}

function parseScopes(raw?: string): string[] {
  if (!raw || !raw.trim()) return [OAUTH_DEFAULT_SCOPE];
  return [...new Set(raw.trim().split(/\s+/).filter(Boolean))];
}

function jsonError(error: string, errorDescription: string, status = 400): Response {
  return new Response(
    JSON.stringify({ error, error_description: errorDescription }),
    {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}

function jsonOk(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function readTextBody(request: Request): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_OAUTH_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('PAYLOAD_TOO_LARGE');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString(
    'utf8',
  );
}

async function parseFormOrJsonBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await readTextBody(request);
  if (!raw.trim()) return {};
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('application/json')) {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('INVALID_BODY');
    }
    return parsed as Record<string, unknown>;
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function extractClientAuth(
  request: Request,
  body: Record<string, unknown>,
): { clientId?: string; clientSecret?: string } {
  const authHeader = request.headers.get('authorization');
  if (authHeader && /^Basic\s+/i.test(authHeader)) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx > 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, idx)),
          clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
        };
      }
    } catch {
      // Ignore malformed Basic header
    }
  }
  return {
    clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
    clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
  };
}

function renderOAuthAuthorizeHtml(opts: {
  actionPath: string;
  pendingId: string;
  clientName?: string;
  resource: string;
  scope: string;
  errorMessage?: string;
}): Response {
  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Autorizar AgentBase — OAuth 2.1</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0e14;
      --card: #121722;
      --border: #252f45;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #f38020;
      --err-bg: rgba(239, 68, 68, 0.14);
      --err-border: rgba(239, 68, 68, 0.42);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 32px 16px; min-height: 100vh;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg); color: var(--text);
      display: grid; place-items: center;
    }
    .wrap { width: 100%; max-width: 480px; }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 14px; padding: 22px; margin-bottom: 14px;
    }
    h1 { margin: 0 0 8px; font-size: 1.35rem; }
    h2 { margin: 0 0 12px; font-size: 1rem; color: var(--text); }
    p { margin: 0 0 12px; color: var(--muted); font-size: 0.92rem; line-height: 1.45; }
    code {
      background: #1b2232; padding: 2px 6px; border-radius: 6px;
      font-size: 0.85em; color: #fdba74;
    }
    label { display: block; font-size: 0.86rem; color: var(--muted); margin-bottom: 6px; }
    input[type="text"], input[type="password"] {
      width: 100%; padding: 10px 12px; margin-bottom: 12px;
      border-radius: 9px; border: 1px solid var(--border);
      background: #090c12; color: var(--text); font: inherit;
    }
    button {
      width: 100%; padding: 11px 14px; border-radius: 9px; border: 0;
      background: var(--accent); color: #111; font-weight: 700; cursor: pointer;
      font-size: 0.94rem;
    }
    .err {
      background: var(--err-bg); border: 1px solid var(--err-border);
      color: #fecaca; padding: 10px 12px; border-radius: 10px;
      margin-bottom: 14px; font-size: 0.9rem;
    }
  </style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <h1>Autorizar AgentBase</h1>
      <p>
        El cliente <strong>${escapeHtml(opts.clientName || 'Agente MCP')}</strong> solicita acceso
        <code>${escapeHtml(opts.scope)}</code> al servidor <code>${escapeHtml(opts.resource)}</code>
        (incluye bases, vistas y suscripciones de eventos push).
      </p>
      ${opts.errorMessage ? `<div class="err" role="alert">${escapeHtml(opts.errorMessage)}</div>` : ''}
    </div>

    <div class="card">
      <h2>Opción 1 · Token de acceso (MCP_API_TOKEN o mcp_u_...)</h2>
      <form method="post" action="${escapeHtml(opts.actionPath)}">
        <input type="hidden" name="pending_id" value="${escapeHtml(opts.pendingId)}" />
        <label for="oauth_token">Bearer Token</label>
        <input id="oauth_token" type="password" name="token" autocomplete="off" required placeholder="Token administrador o mcp_u_..." />
        <button type="submit">Autorizar con token</button>
      </form>
    </div>

    <div class="card">
      <h2>Opción 2 · Usuario y contraseña</h2>
      <form method="post" action="${escapeHtml(opts.actionPath)}">
        <input type="hidden" name="pending_id" value="${escapeHtml(opts.pendingId)}" />
        <label for="oauth_user">Usuario</label>
        <input id="oauth_user" type="text" name="username" autocomplete="username" required placeholder="Ej. ana" />
        <label for="oauth_pass">Contraseña</label>
        <input id="oauth_pass" type="password" name="password" autocomplete="current-password" required />
        <button type="submit">Autorizar con usuario</button>
      </form>
    </div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: opts.errorMessage ? 403 : 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://claude.ai https://claude.com http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'",
    },
  });
}

export function isOAuthEndpointPath(pathname: string): boolean {
  return (
    pathname === '/.well-known/oauth-protected-resource' ||
    pathname.startsWith('/.well-known/oauth-protected-resource/') ||
    pathname === '/.well-known/oauth-authorization-server' ||
    pathname.startsWith('/.well-known/oauth-authorization-server/') ||
    pathname === '/.well-known/openid-configuration' ||
    pathname.startsWith('/oauth/')
  );
}

/**
 * Handles OAuth 2.1 + PKCE + RFC 9728 / RFC 8414 / RFC 7591 routes.
 * Returns null if the URL does not target an OAuth endpoint.
 */
export async function handleOAuthRequest(
  request: Request,
  deps: OAuthRouterDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const prefix = deps.workspacePrefix ?? '';
  const issuer = `${deps.origin}${prefix}`;
  const resource = `${issuer}/mcp`;
  const pathname = url.pathname;

  if (!isOAuthEndpointPath(pathname)) {
    return null;
  }

  // RFC 9728 Protected Resource Metadata
  if (
    method === 'GET' &&
    (pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/mcp' ||
      pathname === `/.well-known/oauth-protected-resource${prefix}` ||
      pathname === `/.well-known/oauth-protected-resource${prefix}/mcp`)
  ) {
    return jsonOk({
      resource,
      authorization_servers: [issuer],
      scopes_supported: [OAUTH_DEFAULT_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'AgentBase',
    });
  }

  // RFC 8414 Authorization Server Metadata
  if (
    method === 'GET' &&
    (pathname === '/.well-known/oauth-authorization-server' ||
      pathname === `/.well-known/oauth-authorization-server${prefix}` ||
      pathname === '/.well-known/openid-configuration')
  ) {
    return jsonOk({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: [OAUTH_DEFAULT_SCOPE],
    });
  }

  // RFC 7591 Dynamic Client Registration
  if (method === 'POST' && pathname === '/oauth/register') {
    let body: Record<string, unknown>;
    try {
      body = await parseFormOrJsonBody(request);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      return jsonError('invalid_request', msg === 'PAYLOAD_TOO_LARGE' ? 'Cuerpo demasiado grande.' : 'JSON inválido.', msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400);
    }
    const reg = deps.oauthStore.registerClient(resource, body);
    if (!reg.ok) {
      return jsonError(reg.error, reg.description, 400);
    }
    return jsonOk(reg.client, 201);
  }

  // OAuth 2.1 Authorization Endpoint (GET consent UI)
  if (method === 'GET' && pathname === '/oauth/authorize') {
    const clientId = url.searchParams.get('client_id') ?? '';
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const responseType = url.searchParams.get('response_type') ?? '';
    const codeChallenge = url.searchParams.get('code_challenge') ?? '';
    const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? 'S256';
    const requestedResource = url.searchParams.get('resource') ?? resource;
    const rawScope = url.searchParams.get('scope') ?? OAUTH_DEFAULT_SCOPE;
    const state = url.searchParams.get('state') ?? undefined;

    const clientEntry = deps.oauthStore.getClient(clientId, resource);
    if (!clientEntry || !clientEntry.metadata.redirect_uris.includes(redirectUri)) {
      return jsonError('invalid_client', 'client_id o redirect_uri no registrado.', 400);
    }
    if (responseType !== 'code') {
      return jsonError('unsupported_response_type', 'Solo se soporta response_type=code.', 400);
    }
    if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
      return jsonError('invalid_request', 'Se requiere PKCE code_challenge S256 válido.', 400);
    }
    if (normalizeResourceUri(requestedResource) !== normalizeResourceUri(resource)) {
      return jsonError('invalid_target', `Recurso inválido; se esperaba ${resource}.`, 400);
    }
    const scopes = parseScopes(rawScope);
    if (!scopes.every((s) => s === OAUTH_DEFAULT_SCOPE)) {
      return jsonError('invalid_scope', `El único alcance soportado es ${OAUTH_DEFAULT_SCOPE}.`, 400);
    }

    const pendingId = deps.oauthStore.createPendingAuthorization({
      clientId,
      redirectUri,
      resource,
      scope: scopes.join(' '),
      codeChallenge,
      state,
    });

    return renderOAuthAuthorizeHtml({
      actionPath: `${prefix}/oauth/authorize`,
      pendingId,
      clientName: clientEntry.metadata.client_name,
      resource,
      scope: scopes.join(' '),
    });
  }

  // OAuth 2.1 Authorization Endpoint (POST credential verification & redirect)
  if (method === 'POST' && pathname === '/oauth/authorize') {
    const reqOrigin = request.headers.get('origin');
    if (reqOrigin && reqOrigin !== deps.origin) {
      return jsonError('access_denied', 'Origen inválido.', 403);
    }

    let body: Record<string, unknown>;
    try {
      body = await parseFormOrJsonBody(request);
    } catch {
      return jsonError('invalid_request', 'Cuerpo inválido.', 400);
    }

    const pendingId = typeof body.pending_id === 'string' ? body.pending_id : '';
    const pending = pendingId ? deps.oauthStore.consumePendingAuthorization(pendingId) : null;
    if (!pending) {
      return jsonError('invalid_request', 'Solicitud OAuth expirada o inválida. Reinicia la autorización desde tu cliente.', 400);
    }

    let principalType: 'root' | 'user' | null = null;
    let userId: string | undefined;
    let secretFp: string | undefined;

    const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (rawToken) {
      if (deps.verifyRootToken && (await deps.verifyRootToken(rawToken))) {
        principalType = 'root';
        secretFp = deps.getRootSecretFingerprint?.();
      } else {
        const userPrincipal = deps.authStore.authenticateToken(rawToken);
        if (userPrincipal) {
          principalType = 'user';
          userId = userPrincipal.id;
        }
      }
    } else if (username && password) {
      const userPrincipal = await deps.authStore.authenticatePasswordAsync(username, password);
      if (userPrincipal) {
        principalType = 'user';
        userId = userPrincipal.id;
      }
    }

    if (!principalType) {
      const nextPendingId = deps.oauthStore.createPendingAuthorization({
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        resource: pending.resource,
        scope: pending.scope,
        codeChallenge: pending.codeChallenge,
        state: pending.state,
      });
      const clientEntry = deps.oauthStore.getClient(pending.clientId, pending.resource);
      return renderOAuthAuthorizeHtml({
        actionPath: `${prefix}/oauth/authorize`,
        pendingId: nextPendingId,
        clientName: clientEntry?.metadata.client_name,
        resource: pending.resource,
        scope: pending.scope,
        errorMessage: 'Credenciales inválidas. Verifica el token o usuario/contraseña e inténtalo de nuevo.',
      });
    }

    const code = deps.oauthStore.issueAuthorizationCode({
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      resource: pending.resource,
      scope: pending.scope,
      codeChallenge: pending.codeChallenge,
      principalType,
      userId,
      secretFp,
    });

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (pending.state !== undefined) {
      redirectUrl.searchParams.set('state', pending.state);
    }
    return new Response(null, {
      status: 303,
      headers: {
        location: redirectUrl.href,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  // OAuth 2.1 Token Endpoint
  if (method === 'POST' && pathname === '/oauth/token') {
    let body: Record<string, unknown>;
    try {
      body = await parseFormOrJsonBody(request);
    } catch {
      return jsonError('invalid_request', 'Cuerpo inválido.', 400);
    }

    const { clientId, clientSecret } = extractClientAuth(request, body);
    if (!clientId) {
      return jsonError('invalid_client', 'Falta client_id.', 401);
    }
    const clientEntry = deps.oauthStore.getClient(clientId, resource);
    if (!clientEntry) {
      return jsonError('invalid_client', 'Cliente OAuth no registrado.', 401);
    }
    if (clientEntry.metadata.token_endpoint_auth_method === 'client_secret_post') {
      if (
        !clientSecret ||
        !clientEntry.clientSecretHash ||
        !constantTimeEquals(sha256Hex(clientSecret), clientEntry.clientSecretHash)
      ) {
        return jsonError('invalid_client', 'client_secret inválido.', 401);
      }
    }

    const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';
    const requestedResource = typeof body.resource === 'string' ? body.resource : undefined;

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
      const exchange = deps.oauthStore.exchangeAuthorizationCode({
        clientId,
        code,
        redirectUri,
        codeVerifier,
        resource: requestedResource,
        expectedResource: resource,
        authStore: deps.authStore,
        expectedRootSecretFp: deps.getRootSecretFingerprint?.(),
      });
      if (!exchange.ok) {
        return jsonError(exchange.error, exchange.description, 400);
      }
      return jsonOk(exchange.tokens);
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const scope = typeof body.scope === 'string' ? body.scope : undefined;
      const refreshed = deps.oauthStore.exchangeRefreshToken({
        clientId,
        refreshToken,
        resource: requestedResource,
        expectedResource: resource,
        scope,
        authStore: deps.authStore,
        expectedRootSecretFp: deps.getRootSecretFingerprint?.(),
      });
      if (!refreshed.ok) {
        return jsonError(refreshed.error, refreshed.description, 400);
      }
      return jsonOk(refreshed.tokens);
    }

    return jsonError('unsupported_grant_type', `grant_type no soportado: "${grantType}".`, 400);
  }

  // OAuth 2.1 Revocation Endpoint
  if (method === 'POST' && pathname === '/oauth/revoke') {
    let body: Record<string, unknown>;
    try {
      body = await parseFormOrJsonBody(request);
    } catch {
      return jsonError('invalid_request', 'Cuerpo inválido.', 400);
    }
    const { clientId } = extractClientAuth(request, body);
    const token = typeof body.token === 'string' ? body.token : '';
    if (token) {
      deps.oauthStore.revokeToken(token, clientId);
    }
    return new Response(null, {
      status: 200,
      headers: { 'cache-control': 'no-store' },
    });
  }

  return jsonError('not_found', `Endpoint OAuth no encontrado: ${method} ${pathname}`, 404);
}
