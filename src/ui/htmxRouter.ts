import { createHmac, timingSafeEqual } from 'node:crypto';
import { isVirtualField } from '../airtable/fieldEngine.js';
import type { AirtableFieldDefinition, AirtableTable } from '../airtable/types.js';
import {
  canPerform,
  canReadPhysicalTable,
  ROOT_ADMIN_PRINCIPAL,
  type AuthPrincipal,
  type PermissionAction,
} from '../auth/authTypes.js';
import { matchesAllFilters } from '../events/filterEngine.js';
import type { EventOccurrence, FilterCondition } from '../types.js';
import {
  renderFormFeedback,
  renderFormPage,
  renderIndexPage,
  renderLoginPage,
  renderViewFragment,
  renderViewPage,
} from './htmxRenderer.js';
import type { UiPageRecord, UiRouterDeps } from './uiTypes.js';

const MAX_UI_BODY_BYTES = 256 * 1024;
const BASE_PATH_HEADER_RE = /^(?:\/w\/[A-Za-z0-9_-]{1,64})?\/app$/;
const CSRF_BUCKET_MS = 3_600_000;
const SESSION_COOKIE_NAME = 'mcp_ui_session';
const SESSION_TTL_SECONDS = 86_400;

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
};

function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...SECURITY_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function errorHtmlResponse(title: string, message: string, status: number, extraHeaders?: Record<string, string>): Response {
  const safe = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${escapeBasic(title)}</title></head><body style="font-family:system-ui,sans-serif;background:#090b10;color:#f1f5f9;padding:40px;"><main style="max-width:600px;margin:0 auto;background:#121722;border:1px solid rgba(148,163,184,0.2);border-radius:12px;padding:24px;"><h1 style="margin-top:0;">${escapeBasic(title)}</h1><p style="color:#94a3b8;">${escapeBasic(message)}</p></main></body></html>`;
  return htmlResponse(safe, status, extraHeaders);
}

function escapeBasic(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createCsrfToken(secret: string, slug: string, nowMs = Date.now()): string {
  const bucket = Math.floor(nowMs / CSRF_BUCKET_MS);
  const sig = createHmac('sha256', secret).update(`${slug}:${bucket}`).digest('hex');
  return `${bucket}.${sig}`;
}

export function verifyCsrfToken(
  secret: string,
  slug: string,
  token: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const bucketStr = token.slice(0, dot);
  const sigHex = token.slice(dot + 1);
  if (!/^\d+$/.test(bucketStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return false;
  }
  const bucket = Number(bucketStr);
  const currentBucket = Math.floor(nowMs / CSRF_BUCKET_MS);
  if (bucket !== currentBucket && bucket !== currentBucket - 1) {
    return false;
  }
  const expectedBuf = createHmac('sha256', secret).update(`${slug}:${bucket}`).digest();
  const actualBuf = Buffer.from(sigHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function resolveUiBasePath(request: Request): string {
  const header = request.headers.get('x-ui-base-path')?.trim();
  if (header && BASE_PATH_HEADER_RE.test(header)) {
    return header;
  }
  return '/app';
}

function parseCookies(request: Request): Map<string, string> {
  const map = new Map<string, string>();
  const raw = request.headers.get('cookie');
  if (!raw) return map;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      map.set(key, decodeURIComponent(val));
    } catch {
      map.set(key, val);
    }
  }
  return map;
}

function isSecureRequest(request: Request, url: URL): boolean {
  if (url.protocol === 'https:') return true;
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https';
}

function buildSessionCookie(
  rawToken: string,
  opts: { maxAge: number; basePath: string; secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${opts.basePath}`,
    `Max-Age=${opts.maxAge}`,
  ];
  if (opts.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function sanitizeNextPath(rawNext: string | null | undefined, basePath: string): string {
  if (!rawNext) return basePath;
  const trimmed = rawNext.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.startsWith('//')) {
    return basePath;
  }
  if (trimmed === basePath || trimmed.startsWith(`${basePath}/`)) {
    return trimmed;
  }
  return basePath;
}

export function canAccessUiPage(
  principal: AuthPrincipal,
  page: UiPageRecord,
  action: PermissionAction,
): boolean {
  if (principal.isRootAdmin) {
    return true;
  }
  if (!canPerform(principal, action, { baseId: page.baseId, table: page.tableSlug })) {
    return false;
  }
  if (page.allowedUsers.length > 0) {
    const allowedLower = page.allowedUsers.map((u) => u.trim().toLowerCase());
    const nameMatch = allowedLower.includes(principal.name.toLowerCase());
    const idMatch = allowedLower.includes(principal.id.toLowerCase());
    if (!nameMatch && !idMatch) {
      return false;
    }
  }
  if (page.allowedRoles.length > 0 && !page.allowedRoles.includes(principal.role)) {
    return false;
  }
  return true;
}

function resolveEffectiveUiPrincipal(
  request: Request,
  deps: UiRouterDeps,
): { principal: AuthPrincipal | null; sessionToken?: string } {
  if (deps.principal) {
    return { principal: deps.principal };
  }
  const cookies = parseCookies(request);
  const rawSession = cookies.get(SESSION_COOKIE_NAME);
  if (!rawSession) {
    return { principal: null };
  }
  const session = deps.uiStore.resolveSession(rawSession);
  if (!session) {
    return { principal: null };
  }
  if (session.principalType === 'root') {
    return { principal: ROOT_ADMIN_PRINCIPAL, sessionToken: rawSession };
  }
  if (!session.userId) {
    deps.uiStore.deleteSession(rawSession);
    return { principal: null };
  }
  const activeUser = deps.authStore.getPrincipalById(session.userId);
  if (!activeUser) {
    deps.uiStore.deleteSession(rawSession);
    return { principal: null };
  }
  return { principal: activeUser, sessionToken: rawSession };
}

async function parseRequestFields(request: Request): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (contentLength > MAX_UI_BODY_BYTES) {
    throw new Error('El cuerpo de la petición excede 256 KB.');
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_UI_BODY_BYTES) {
    throw new Error('El cuerpo de la petición excede 256 KB.');
  }
  if (!raw.trim()) return {};

  const ctype = (request.headers.get('content-type') ?? '').toLowerCase();
  if (ctype.includes('application/json')) {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('El cuerpo JSON debe ser un objeto.');
    }
    return parsed as Record<string, unknown>;
  }

  const params = new URLSearchParams(raw);
  const out: Record<string, unknown> = {};
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

function coerceFieldValue(
  field: AirtableFieldDefinition,
  raw: unknown,
  fromForm: boolean,
): unknown {
  if (field.type === 'checkbox') {
    if (raw === undefined) {
      return fromForm ? false : undefined;
    }
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  }

  if (raw === undefined) {
    return undefined;
  }

  if (raw === '' || raw === null) {
    if (field.type === 'multi_select') return [];
    if (field.type === 'link' && field.options.multiple) return [];
    return null;
  }

  switch (field.type) {
    case 'number':
    case 'currency':
    case 'percent':
    case 'rating': {
      const n = Number(raw);
      if (Number.isNaN(n)) {
        throw new Error(`El campo "${field.name}" debe ser un número válido.`);
      }
      return n;
    }
    case 'multi_select': {
      if (Array.isArray(raw)) {
        return raw.map((item) => String(item).trim()).filter(Boolean);
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
          const parsed: unknown = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return parsed.map((item) => String(item).trim()).filter(Boolean);
          }
        }
        return trimmed
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
      return [String(raw)];
    }
    case 'link': {
      if (field.options.multiple) {
        return Array.isArray(raw) ? raw.map(String).filter(Boolean) : [String(raw)].filter(Boolean);
      }
      return Array.isArray(raw) ? String(raw[0] ?? '') : String(raw);
    }
    case 'json': {
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw);
        } catch {
          throw new Error(`El campo JSON "${field.name}" contiene sintaxis inválida.`);
        }
      }
      return raw;
    }
    default:
      return Array.isArray(raw) ? String(raw[0] ?? '') : raw;
  }
}

function buildAllowedPayloadFromSubmission(opts: {
  rawBody: Record<string, unknown>;
  table: AirtableTable;
  allowedFieldNames: string[];
  fromForm: boolean;
  includeAbsentCheckboxes: boolean;
}): Record<string, unknown> {
  const fieldByName = new Map(opts.table.fields.map((f) => [f.name, f]));
  const result: Record<string, unknown> = {};

  for (const name of opts.allowedFieldNames) {
    const def = fieldByName.get(name);
    if (!def || isVirtualField(def.type)) continue;

    const hasKey = Object.prototype.hasOwnProperty.call(opts.rawBody, name);
    if (!hasKey) {
      if (def.type === 'checkbox' && opts.includeAbsentCheckboxes) {
        result[name] = false;
      }
      continue;
    }

    const coerced = coerceFieldValue(def, opts.rawBody[name], opts.fromForm);
    if (coerced !== undefined) {
      result[name] = coerced;
    }
  }
  return result;
}

function loadPageRecords(
  deps: UiRouterDeps,
  page: UiPageRecord,
  options: { searchQuery: string; limit: number; offset: number },
): { table: AirtableTable; rows: Record<string, unknown>[]; total: number; combinedFilters: FilterCondition[] } {
  const table = deps.airtable.getTable(page.baseId, page.tableSlug);
  const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
  const combinedFilters: FilterCondition[] = [
    ...(view?.filters ?? []),
    ...page.forcedFilters,
  ];
  const sorts = page.sorts.length > 0 ? page.sorts : (view?.sorts ?? []);

  const readRes = deps.airtable.readRecords(page.baseId, page.tableSlug, {
    filters: combinedFilters,
    sorts,
    limit: options.searchQuery ? 200 : options.limit,
    offset: options.searchQuery ? 0 : options.offset,
    expandLinks: true,
  });

  if (!options.searchQuery.trim()) {
    return { table, rows: readRes.rows, total: readRes.total, combinedFilters };
  }

  const needle = options.searchQuery.trim().toLowerCase();
  const matched = readRes.rows.filter((row) =>
    Object.values(row).some((val) => {
      if (val === null || val === undefined) return false;
      const text = typeof val === 'object' ? JSON.stringify(val) : String(val);
      return text.toLowerCase().includes(needle);
    }),
  );
  return {
    table,
    rows: matched.slice(options.offset, options.offset + options.limit),
    total: matched.length,
    combinedFilters,
  };
}

function handleUiSseStream(
  request: Request,
  deps: UiRouterDeps,
  effectivePrincipal: AuthPrincipal | null,
  page: UiPageRecord,
  table: AirtableTable,
  forcedFilters: FilterCondition[],
): Response {
  const url = new URL(request.url);
  const rawHb = url.searchParams.get('heartbeatMs');
  const heartbeatMs = rawHb !== null ? Math.max(0, Math.min(Number(rawHb) || 0, 60_000)) : 20_000;

  let cleanupFn: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

      const sendFrame = (eventName: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          cleanup();
        }
      };

      const matchesForced = (occ: EventOccurrence): boolean => {
        if (occ.data.table !== table.physicalTable) return false;
        if (effectivePrincipal && !canReadPhysicalTable(effectivePrincipal, occ.data.table)) {
          return false;
        }
        if (forcedFilters.length === 0) return true;
        return (
          matchesAllFilters(occ.data.after, forcedFilters) ||
          matchesAllFilters(occ.data.before, forcedFilters)
        );
      };

      const unsubscribe = deps.hub.addStreamListener(
        {
          table: table.physicalTable,
          operations: ['create', 'update', 'delete'],
          filters: forcedFilters,
          matchTarget: 'any',
        },
        (occ: EventOccurrence) => {
          if (matchesForced(occ)) {
            sendFrame('db_event', {
              eventId: occ.eventId,
              operation: occ.data.operation,
              rowId: occ.data.rowId,
            });
          }
        },
      );

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe();
        request.signal?.removeEventListener('abort', cleanup);
        try {
          controller.close();
        } catch {
          // Stream closed
        }
      };
      cleanupFn = cleanup;

      sendFrame('active', { slug: page.slug, table: table.slug });

      if (heartbeatMs > 0 && !closed) {
        heartbeatTimer = setInterval(() => {
          sendFrame('heartbeat', { ts: Date.now() });
        }, heartbeatMs);
      }

      request.signal?.addEventListener('abort', cleanup, { once: true });
    },
    cancel() {
      cleanupFn?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function handleUiRequest(request: Request, deps: UiRouterDeps): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const basePath = resolveUiBasePath(request);
  const csrfSecret = deps.uiStore.getCsrfSecret();
  const secure = isSecureRequest(request, url);
  const resolvedAuth = resolveEffectiveUiPrincipal(request, deps);
  const effectivePrincipal = resolvedAuth.principal;
  const logoutCsrfToken = createCsrfToken(csrfSecret, '_logout');

  if (url.pathname === '/app' || url.pathname === '/app/') {
    if (method !== 'GET') {
      return errorHtmlResponse('Método no permitido', 'Solo se permite GET en /app.', 405);
    }
    const allPages = deps.uiStore.listPages().filter((p) => p.enabled);
    const visiblePages = effectivePrincipal
      ? allPages.filter((p) =>
          canAccessUiPage(effectivePrincipal, p, p.type === 'form' ? 'create' : 'read'),
        )
      : allPages.filter((p) => p.accessMode !== 'authenticated');
    return htmlResponse(
      renderIndexPage(visiblePages, basePath, {
        principal: effectivePrincipal,
        logoutCsrfToken,
      }),
    );
  }

  const subPath = url.pathname.replace(/^\/app\/?/, '');
  const segments = subPath.split('/').filter(Boolean).map(decodeURIComponent);
  if (segments.length === 0) {
    return errorHtmlResponse('No encontrado', 'Ruta UI inválida.', 404);
  }

  // GET / POST /app/_login
  if (segments.length === 1 && segments[0] === '_login') {
    if (method === 'GET') {
      const nextPath = sanitizeNextPath(url.searchParams.get('next'), basePath);
      const csrfToken = createCsrfToken(csrfSecret, '_login');
      return htmlResponse(renderLoginPage({ basePath, csrfToken, nextPath }));
    }

    if (method === 'POST') {
      const rawBody = await parseRequestFields(request);
      const nextPath = sanitizeNextPath(
        typeof rawBody.next === 'string' ? rawBody.next : undefined,
        basePath,
      );
      const csrfHeader = request.headers.get('x-csrf-token')?.trim();
      const submittedCsrf =
        csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);

      if (!verifyCsrfToken(csrfSecret, '_login', submittedCsrf)) {
        return htmlResponse(
          renderLoginPage({
            basePath,
            csrfToken: createCsrfToken(csrfSecret, '_login'),
            nextPath,
            errorMessage: 'Token CSRF inválido o expirado. Inténtalo de nuevo.',
          }),
          403,
        );
      }

      let sessionPrincipalType: 'root' | 'user' | null = null;
      let sessionUserId: string | undefined;

      const rawTokenInput = typeof rawBody.token === 'string' ? rawBody.token.trim() : '';
      const rawUsername = typeof rawBody.username === 'string' ? rawBody.username.trim() : '';
      const rawPassword = typeof rawBody.password === 'string' ? rawBody.password : '';

      if (rawTokenInput) {
        if (deps.verifyRootToken && (await deps.verifyRootToken(rawTokenInput))) {
          sessionPrincipalType = 'root';
        } else {
          const userP = deps.authStore.authenticateToken(rawTokenInput);
          if (userP) {
            sessionPrincipalType = 'user';
            sessionUserId = userP.id;
          }
        }
      } else if (rawUsername && rawPassword) {
        const userP = deps.authStore.authenticatePassword(rawUsername, rawPassword);
        if (userP) {
          sessionPrincipalType = 'user';
          sessionUserId = userP.id;
        }
      }

      if (!sessionPrincipalType) {
        return htmlResponse(
          renderLoginPage({
            basePath,
            csrfToken: createCsrfToken(csrfSecret, '_login'),
            nextPath,
            errorMessage: 'Credenciales inválidas o cuenta deshabilitada.',
          }),
          401,
        );
      }

      const createdSession = deps.uiStore.createSession({
        principalType: sessionPrincipalType,
        userId: sessionUserId,
        ttlSeconds: SESSION_TTL_SECONDS,
      });

      const headers: Record<string, string> = {
        location: nextPath,
        'set-cookie': buildSessionCookie(createdSession.sessionToken, {
          maxAge: SESSION_TTL_SECONDS,
          basePath,
          secure,
        }),
      };
      if (request.headers.get('hx-request') === 'true') {
        headers['hx-redirect'] = nextPath;
      }

      return new Response('', {
        status: 303,
        headers: {
          ...SECURITY_HEADERS,
          ...headers,
        },
      });
    }

    return errorHtmlResponse('Método no permitido', 'Usa GET o POST en /_login.', 405);
  }

  // POST /app/_logout
  if (segments.length === 1 && segments[0] === '_logout') {
    if (method !== 'POST') {
      return errorHtmlResponse('Método no permitido', 'Usa POST en /_logout.', 405);
    }
    const rawBody = await parseRequestFields(request);
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);

    if (!verifyCsrfToken(csrfSecret, '_logout', submittedCsrf)) {
      return errorHtmlResponse('CSRF inválido', 'Token CSRF inválido al cerrar sesión.', 403);
    }

    if (resolvedAuth.sessionToken) {
      deps.uiStore.deleteSession(resolvedAuth.sessionToken);
    }

    const redirectTo = `${basePath}/_login`;
    const headers: Record<string, string> = {
      location: redirectTo,
      'set-cookie': buildSessionCookie('', {
        maxAge: 0,
        basePath,
        secure,
      }),
    };
    if (request.headers.get('hx-request') === 'true') {
      headers['hx-redirect'] = redirectTo;
    }

    return new Response('', {
      status: 303,
      headers: {
        ...SECURITY_HEADERS,
        ...headers,
      },
    });
  }

  const slug = segments[0];
  const page = deps.uiStore.getPageBySlug(slug);
  if (!page || !page.enabled) {
    return errorHtmlResponse('No encontrado', `La página "${slug}" no existe o está deshabilitada.`, 404);
  }

  // GET /app/:slug
  if (method === 'GET' && segments.length === 1) {
    if (page.accessMode === 'authenticated' && !effectivePrincipal) {
      const acceptsHtml = (request.headers.get('accept') ?? '').toLowerCase().includes('text/html');
      if (acceptsHtml && !request.headers.get('authorization')) {
        const loginUrl = `${basePath}/_login?next=${encodeURIComponent(`${basePath}/${page.slug}`)}`;
        return new Response('', {
          status: 302,
          headers: {
            ...SECURITY_HEADERS,
            location: loginUrl,
          },
        });
      }
      return errorHtmlResponse(
        'Autenticación requerida',
        'Esta vista requiere iniciar sesión o enviar un Bearer token válido.',
        401,
        { 'www-authenticate': 'Bearer' },
      );
    }
    if (
      effectivePrincipal &&
      !canAccessUiPage(effectivePrincipal, page, page.type === 'form' ? 'create' : 'read')
    ) {
      return errorHtmlResponse(
        'Acceso denegado',
        'Tus credenciales no tienen permiso para ver esta página.',
        403,
      );
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug);
    const table = deps.airtable.getTable(page.baseId, page.tableSlug);

    if (page.type === 'form') {
      return htmlResponse(
        renderFormPage({
          page,
          table,
          airtable: deps.airtable,
          csrfToken,
          basePath,
          principal: effectivePrincipal,
          logoutCsrfToken,
        }),
      );
    }

    const searchQuery = url.searchParams.get('q') ?? '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') ?? page.pageSize) || page.pageSize, 100));
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
    const loaded = loadPageRecords(deps, page, { searchQuery, limit, offset });

    return htmlResponse(
      renderViewPage({
        page,
        table: loaded.table,
        airtable: deps.airtable,
        rows: loaded.rows,
        total: loaded.total,
        limit,
        offset,
        searchQuery,
        csrfToken,
        basePath,
        principal: effectivePrincipal,
        logoutCsrfToken,
      }),
    );
  }

  // GET /app/:slug/fragment
  if (method === 'GET' && segments.length === 2 && segments[1] === 'fragment') {
    if (page.type === 'form' || page.accessMode !== 'public_read') {
      if (!effectivePrincipal) {
        return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
          'www-authenticate': 'Bearer',
        });
      }
      if (!canAccessUiPage(effectivePrincipal, page, 'read')) {
        return errorHtmlResponse('Acceso denegado', 'Sin permiso de lectura en esta página.', 403);
      }
    } else if (effectivePrincipal && !canAccessUiPage(effectivePrincipal, page, 'read')) {
      return errorHtmlResponse('Acceso denegado', 'Sin permiso de lectura en esta página.', 403);
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug);
    const searchQuery = url.searchParams.get('q') ?? '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') ?? page.pageSize) || page.pageSize, 100));
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
    const loaded = loadPageRecords(deps, page, { searchQuery, limit, offset });

    return htmlResponse(
      renderViewFragment({
        page,
        table: loaded.table,
        rows: loaded.rows,
        total: loaded.total,
        limit,
        offset,
        searchQuery,
        csrfToken,
        basePath,
      }),
    );
  }

  // GET /app/:slug/events (SSE en vivo)
  if (method === 'GET' && segments.length === 2 && segments[1] === 'events') {
    if (page.type === 'form' || page.accessMode !== 'public_read') {
      if (!effectivePrincipal) {
        return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
          'www-authenticate': 'Bearer',
        });
      }
      if (
        !canAccessUiPage(effectivePrincipal, page, 'events') ||
        !canAccessUiPage(effectivePrincipal, page, 'read')
      ) {
        return errorHtmlResponse('Acceso denegado', 'Sin permiso para eventos SSE en esta página.', 403);
      }
    } else if (effectivePrincipal && !canAccessUiPage(effectivePrincipal, page, 'read')) {
      return errorHtmlResponse('Acceso denegado', 'Sin permiso para esta página.', 403);
    }
    const table = deps.airtable.getTable(page.baseId, page.tableSlug);
    const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
    const forcedFilters = [...(view?.filters ?? []), ...page.forcedFilters];
    return handleUiSseStream(request, deps, effectivePrincipal, page, table, forcedFilters);
  }

  // POST /app/:slug/records
  if (method === 'POST' && segments.length === 2 && segments[1] === 'records') {
    if (page.type === 'form') {
      if (page.accessMode === 'authenticated') {
        if (!effectivePrincipal) {
          return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
            'www-authenticate': 'Bearer',
          });
        }
        if (!canAccessUiPage(effectivePrincipal, page, 'create')) {
          return errorHtmlResponse('Acceso denegado', 'Sin permiso de creación en este formulario.', 403);
        }
      } else if (effectivePrincipal && !canAccessUiPage(effectivePrincipal, page, 'create')) {
        return errorHtmlResponse('Acceso denegado', 'Sin permiso de creación en este formulario.', 403);
      }

      const rawBody = await parseRequestFields(request);
      const csrfHeader = request.headers.get('x-csrf-token')?.trim();
      const submittedCsrf =
        csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);

      if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf)) {
        return htmlResponse(
          renderFormFeedback({
            ok: false,
            message: 'Token CSRF inválido o expirado. Recarga la página e inténtalo de nuevo.',
          }),
          403,
        );
      }

      if (page.honeypot && typeof rawBody._hp_website === 'string' && rawBody._hp_website.trim() !== '') {
        return htmlResponse(
          renderFormFeedback({ ok: false, message: 'Envío rechazado por validación anti-spam.' }),
          400,
        );
      }

      const table = deps.airtable.getTable(page.baseId, page.tableSlug);
      const allowedFieldNames = (page.fields ?? []).map((f) => f.name);
      const fromForm = !(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
      try {
        const sanitized = buildAllowedPayloadFromSubmission({
          rawBody,
          table,
          allowedFieldNames,
          fromForm,
          includeAbsentCheckboxes: fromForm,
        });
        const finalPayload = {
          ...sanitized,
          ...(page.hiddenDefaults ?? {}),
        };
        const created = deps.airtable.createRecord(page.baseId, page.tableSlug, finalPayload);
        const headers: Record<string, string> = {};
        if (page.redirectUrl) {
          if (request.headers.get('hx-request') === 'true') {
            headers['hx-redirect'] = page.redirectUrl;
          } else {
            headers['location'] = page.redirectUrl;
          }
        }
        return htmlResponse(
          renderFormFeedback({
            ok: true,
            message: page.successMessage,
            rowId: created.row.id,
          }),
          201,
          headers,
        );
      } catch (err) {
        return htmlResponse(
          renderFormFeedback({
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          }),
          400,
        );
      }
    }

    // View quick-create
    if (page.accessMode !== 'authenticated' || !page.allowCreate) {
      return errorHtmlResponse('Operación no permitida', 'Esta vista no admite creación de registros.', 403);
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'create')) {
      return errorHtmlResponse('Acceso denegado', 'Sin permiso de creación.', 403);
    }

    const rawBody = await parseRequestFields(request);
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf)) {
      return errorHtmlResponse('CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const table = deps.airtable.getTable(page.baseId, page.tableSlug);
    const writableNames = table.fields.filter((f) => !isVirtualField(f.type)).map((f) => f.name);
    const fromForm = !(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
    try {
      const payload = buildAllowedPayloadFromSubmission({
        rawBody,
        table,
        allowedFieldNames: writableNames,
        fromForm,
        includeAbsentCheckboxes: fromForm,
      });
      deps.airtable.createRecord(page.baseId, page.tableSlug, payload);
    } catch (err) {
      return errorHtmlResponse('Error de validación', err instanceof Error ? err.message : String(err), 400);
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug);
    const loaded = loadPageRecords(deps, page, { searchQuery: '', limit: page.pageSize, offset: 0 });
    return htmlResponse(
      renderViewFragment({
        page,
        table: loaded.table,
        rows: loaded.rows,
        total: loaded.total,
        limit: page.pageSize,
        offset: 0,
        searchQuery: '',
        csrfToken,
        basePath,
      }),
      201,
    );
  }

  // PATCH /app/:slug/records/:id
  if ((method === 'PATCH' || method === 'PUT') && segments.length === 3 && segments[1] === 'records') {
    if (page.type === 'form' || page.accessMode !== 'authenticated' || !page.allowUpdate) {
      return errorHtmlResponse('Operación no permitida', 'Esta vista no admite edición.', 403);
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'update')) {
      return errorHtmlResponse('Acceso denegado', 'Sin permiso de actualización.', 403);
    }

    const rawBody = await parseRequestFields(request);
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf)) {
      return errorHtmlResponse('CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const rawId = segments[2];
    const rowId: string | number = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
    const table = deps.airtable.getTable(page.baseId, page.tableSlug);
    const writableNames = table.fields.filter((f) => !isVirtualField(f.type)).map((f) => f.name);
    const fromForm = !(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json');

    try {
      const payload = buildAllowedPayloadFromSubmission({
        rawBody,
        table,
        allowedFieldNames: writableNames,
        fromForm,
        includeAbsentCheckboxes: false,
      });
      deps.airtable.updateRecord(page.baseId, page.tableSlug, rowId, payload);
    } catch (err) {
      return errorHtmlResponse('Error al actualizar', err instanceof Error ? err.message : String(err), 400);
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug);
    const loaded = loadPageRecords(deps, page, { searchQuery: '', limit: page.pageSize, offset: 0 });
    return htmlResponse(
      renderViewFragment({
        page,
        table: loaded.table,
        rows: loaded.rows,
        total: loaded.total,
        limit: page.pageSize,
        offset: 0,
        searchQuery: '',
        csrfToken,
        basePath,
      }),
    );
  }

  // DELETE /app/:slug/records/:id
  if (method === 'DELETE' && segments.length === 3 && segments[1] === 'records') {
    if (page.type === 'form' || page.accessMode !== 'authenticated' || !page.allowDelete) {
      return errorHtmlResponse('Operación no permitida', 'Esta vista no admite borrado.', 403);
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'delete')) {
      return errorHtmlResponse('Acceso denegado', 'Sin permiso de borrado.', 403);
    }

    const rawBody = await parseRequestFields(request);
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader ||
      (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined) ||
      url.searchParams.get('_csrf')?.trim();
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf)) {
      return errorHtmlResponse('CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const rawId = segments[2];
    const rowId: string | number = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
    deps.airtable.deleteRecord(page.baseId, page.tableSlug, rowId);

    const csrfToken = createCsrfToken(csrfSecret, page.slug);
    const loaded = loadPageRecords(deps, page, { searchQuery: '', limit: page.pageSize, offset: 0 });
    return htmlResponse(
      renderViewFragment({
        page,
        table: loaded.table,
        rows: loaded.rows,
        total: loaded.total,
        limit: page.pageSize,
        offset: 0,
        searchQuery: '',
        csrfToken,
        basePath,
      }),
    );
  }

  return errorHtmlResponse('No encontrado', `Endpoint UI no encontrado: ${method} ${url.pathname}`, 404);
}
