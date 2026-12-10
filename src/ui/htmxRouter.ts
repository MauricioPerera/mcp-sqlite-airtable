import {parseDatetimeForm,datetimeMetadataName} from './dateTimeForm.js';
import {BoundedSseQueue} from '../events/boundedSse.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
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
const MAX_RATE_BUCKET_KEYS = 2_000;

export class UiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly title?: string,
  ) {
    super(message);
    this.name = 'UiHttpError';
  }
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const uiRateBuckets = new Map<string, RateBucket>();

function getRateClientKey(request: Request, deps: UiRouterDeps, scope: string): string {
  const ip = deps.trustProxyHeaders
    ? request.headers.get('cf-connecting-ip')?.trim() ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      deps.clientIp ||
      'local'
    : (deps.clientIp ?? 'local');
  return `${scope}:${ip}`;
}

function checkRateLimitCount(key: string, maxCount: number, now = Date.now()): boolean {
  const existing = uiRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    return true;
  }
  return existing.count < maxCount;
}

function recordRateLimitHit(key: string, windowMs: number, now = Date.now()): void {
  if (uiRateBuckets.size >= MAX_RATE_BUCKET_KEYS) {
    for (const [k, v] of uiRateBuckets) {
      if (v.resetAt <= now) {
        uiRateBuckets.delete(k);
      }
      if (uiRateBuckets.size < MAX_RATE_BUCKET_KEYS) break;
    }
    if (uiRateBuckets.size >= MAX_RATE_BUCKET_KEYS) {
      const oldest = uiRateBuckets.keys().next().value;
      if (oldest !== undefined) uiRateBuckets.delete(oldest);
    }
  }
  const existing = uiRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    uiRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
  } else {
    existing.count += 1;
  }
}

import {htmxLiveClient} from './htmxLiveClient.js';

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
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

export function createCsrfToken(
  secret: string,
  slug: string,
  nowMs = Date.now(),
  binding = 'anon',
): string {
  const bucket = Math.floor(nowMs / CSRF_BUCKET_MS);
  const sig = createHmac('sha256', secret).update(`${slug}:${binding}:${bucket}`).digest('hex');
  return `${bucket}.${sig}`;
}

export function verifyCsrfToken(
  secret: string,
  slug: string,
  token: string | undefined,
  nowMs = Date.now(),
  binding = 'anon',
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
  const expectedBuf = createHmac('sha256', secret).update(`${slug}:${binding}:${bucket}`).digest();
  const actualBuf = Buffer.from(sigHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function resolveCsrfBinding(auth: { principal: AuthPrincipal | null; sessionToken?: string }): string {
  if (auth.sessionToken) {
    return createHash('sha256').update(auth.sessionToken, 'utf8').digest('hex');
  }
  if (auth.principal) {
    return `bearer:${auth.principal.id}`;
  }
  return 'anon';
}

function assertSameOriginMutation(request: Request, url: URL): void {
  const origin = request.headers.get('origin')?.trim();
  if (origin && origin !== url.origin) {
    throw new UiHttpError(403, 'Origen cruzado no permitido en mutaciones UI.', 'CSRF / Origin inválido');
  }
  const secSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secSite === 'cross-site') {
    throw new UiHttpError(403, 'Petición cross-site rechazada.', 'CSRF / Sec-Fetch-Site');
  }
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
    return { principal: deps.store.currentPrincipal(deps.principal) };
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
    const expectedFp = deps.getRootSecretFingerprint?.();
    if (expectedFp && session.secretFp !== expectedFp) {
      deps.uiStore.deleteSession(rawSession);
      return { principal: null };
    }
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

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new UiHttpError(413, 'El cuerpo de la petición excede 256 KB.', 'Payload demasiado grande');
  }
  if (!request.body) {
    return '';
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new UiHttpError(413, 'El cuerpo de la petición excede 256 KB.', 'Payload demasiado grande');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

async function parseRequestFields(request: Request): Promise<Record<string, unknown>> {
  const raw = await readBoundedRequestText(request, MAX_UI_BODY_BYTES);
  if (!raw.trim()) return {};

  const ctype = (request.headers.get('content-type') ?? '').toLowerCase();
  if (ctype.includes('application/json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UiHttpError(400, 'El cuerpo JSON está mal formado.', 'JSON inválido');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new UiHttpError(400, 'El cuerpo JSON debe ser un objeto.', 'JSON inválido');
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
    const value=fromForm&&Array.isArray(raw)?raw.at(-1):raw;
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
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
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              return parsed.map((item) => String(item).trim()).filter(Boolean);
            }
          } catch {
            throw new UiHttpError(400, `El campo "${field.name}" contiene un arreglo JSON inválido.`);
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

    const coerced = opts.fromForm&&def.type==='datetime'?parseDatetimeForm(opts.rawBody[name],opts.rawBody[datetimeMetadataName(name)]):coerceFieldValue(def, opts.rawBody[name], opts.fromForm);
    if (coerced !== undefined) {
      result[name] = coerced;
    }
  }
  return result;
}

export function resolveViewWritableFields(
  table: AirtableTable,
  page: UiPageRecord,
  combinedFilters: FilterCondition[],
  viewVisibleFields?: string[],
): string[] {
  const lockedCols = new Set(combinedFilters.map((f) => f.column));
  const baseVisible = page.visibleFields?.length ? page.visibleFields : viewVisibleFields;
  const allowedVisible = baseVisible?.length
    ? new Set([
        ...baseVisible,
        ...(page.type === 'kanban' && page.groupBy ? [page.groupBy] : []),
      ])
    : null;
  return table.fields
    .filter(
      (f) =>
        !isVirtualField(f.type) &&
        !lockedCols.has(f.name) &&
        (!allowedVisible || allowedVisible.has(f.name)),
    )
    .map((f) => f.name);
}

function canExpandLinksForPrincipal(
  deps: UiRouterDeps,
  principal: AuthPrincipal | null,
  page: UiPageRecord,
): boolean {
  if (!principal) {
    return page.accessMode === 'public_read';
  }
  return deps.airtable
    .getLinkTargetTables(page.baseId, page.tableSlug)
    .every((target) => canPerform(principal, 'read', { baseId: page.baseId, table: target }));
}

function extractForcedEqualityDefaults(filters: FilterCondition[]): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const f of filters) {
    if (f.operator === 'eq' && f.column !== 'id') {
      defaults[f.column] = f.value;
    }
  }
  return defaults;
}

function loadPageRecords(
  deps: UiRouterDeps,
  page: UiPageRecord,
  principal: AuthPrincipal | null,
  options: { searchQuery: string; limit: number; offset: number },
): {
  table: AirtableTable;
  rows: Record<string, unknown>[];
  total: number;
  combinedFilters: FilterCondition[];
  viewVisibleFields?: string[];
  writableFieldNames: string[];
} {
  const table = deps.airtable.getTable(page.baseId, page.tableSlug);
  const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
  const combinedFilters: FilterCondition[] = [
    ...(view?.filters ?? []),
    ...page.forcedFilters,
  ];
  const sorts = page.sorts.length > 0 ? page.sorts : (view?.sorts ?? []);
  const visibleFields = page.visibleFields?.length
    ? [
        ...new Set([
          ...page.visibleFields,
          ...(page.type === 'kanban' && page.groupBy ? [page.groupBy] : []),
        ]),
      ]
    : view?.visibleFields;
  const writableFieldNames = resolveViewWritableFields(
    table,
    page,
    combinedFilters,
    view?.visibleFields,
  );
  const expandLinks = canExpandLinksForPrincipal(deps, principal, page);

  if (!options.searchQuery.trim()) {
    const readRes = deps.airtable.readRecords(page.baseId, page.tableSlug, {
      filters: combinedFilters,
      sorts,
      visibleFields,
      limit: options.limit,
      offset: options.offset,
      expandLinks,
    });
    return {
      table,
      rows: readRes.rows,
      total: readRes.total,
      combinedFilters,
      viewVisibleFields: view?.visibleFields,
      writableFieldNames,
    };
  }

  const needle = options.searchQuery.trim().toLowerCase();
  const matched: Record<string, unknown>[] = [];
  const PAGE_SIZE = 200;
  const MAX_SEARCH_SCAN = 2_000;
  let scanOffset = 0;

  while (scanOffset < MAX_SEARCH_SCAN) {
    const batch = deps.airtable.readRecords(page.baseId, page.tableSlug, {
      filters: combinedFilters,
      sorts,
      visibleFields,
      limit: PAGE_SIZE,
      offset: scanOffset,
      expandLinks,
    });
    for (const row of batch.rows) {
      const hit = Object.values(row).some((val) => {
        if (val === null || val === undefined) return false;
        const text = typeof val === 'object' ? JSON.stringify(val) : String(val);
        return text.toLowerCase().includes(needle);
      });
      if (hit) matched.push(row);
    }
    scanOffset += batch.rows.length;
    if (batch.rows.length < PAGE_SIZE || scanOffset >= batch.total) {
      break;
    }
  }

  return {
    table,
    rows: matched.slice(options.offset, options.offset + options.limit),
    total: matched.length,
    combinedFilters,
    viewVisibleFields: view?.visibleFields,
    writableFieldNames,
  };
}

function parseUiHeartbeatMs(rawHb: string | null): number {
  if (rawHb === null || rawHb.trim() === '') return 20_000;
  const n = Number(rawHb);
  if (!Number.isFinite(n) || n < 0) return 20_000;
  if (n === 0) return 0;
  return Math.max(1_000, Math.min(Math.trunc(n), 60_000));
}

function viewMutationErrorResponse(
  request: Request,
  title: string,
  message: string,
  status: number,
): Response {
  if (request.headers.get('hx-request') === 'true') {
    return htmlResponse(renderFormFeedback({ ok: false, message }), status, {
      'hx-retarget': '#ui-view-feedback',
      'hx-reswap': 'innerHTML',
    });
  }
  return errorHtmlResponse(title, message, status);
}

function handleUiSseStream(
  request: Request,
  deps: UiRouterDeps,
  effectivePrincipal: AuthPrincipal | null,
  page: UiPageRecord,
  table: AirtableTable,
  forcedFilters: FilterCondition[],
): Response {
  let authorizedStream=()=>true;
  const url = new URL(request.url);
  const heartbeatMs = parseUiHeartbeatMs(url.searchParams.get('heartbeatMs'));

  let cleanupFn: (() => void) | undefined;
  let output:BoundedSseQueue|undefined;
  let unsubscribeFn: (() => void) | undefined;
  const matchesForced = (occ: EventOccurrence): boolean => {
    if (occ.data.table !== table.physicalTable) return false;
    const current=resolveEffectiveUiPrincipal(request,deps).principal;
    if (effectivePrincipal && (!current || !canAccessUiPage(current,page,'read') || !canAccessUiPage(current,page,'events'))) {
      return false;
    }
    if (forcedFilters.length === 0) return true;
    return (
      matchesAllFilters(occ.data.after, forcedFilters) ||
      matchesAllFilters(occ.data.before, forcedFilters)
    );
  };

  try {
    unsubscribeFn = deps.hub.addStreamListener(
      {
        table: table.physicalTable,
        operations: ['create', 'update', 'delete'],
        filters: forcedFilters,
        matchTarget: 'any',
      },
      (occ: EventOccurrence) => {
        if(!authorizedStream()){output?.abort();return;}
        if(effectivePrincipal&&!resolveEffectiveUiPrincipal(request,deps).principal){output?.abort();return;}
        if (matchesForced(occ)) {
          sendSseFrame?.('db_event', {
            eventId: occ.eventId,
            operation: occ.data.operation,
            rowId: occ.data.rowId,
          });
        }
      },
    );
  } catch (err) {
    return errorHtmlResponse(
      'Límite de conexiones SSE',
      err instanceof Error ? err.message : 'Demasiadas conexiones SSE activas.',
      429,
    );
  }

  const currentFilters=()=>{try{const current=deps.uiStore.getPageById(page.id);if(!current)return null;const view=current.viewId?deps.airtable.getView(current.viewId):null;return JSON.stringify([...(view?.filters??[]),...current.forcedFilters]);}catch{return null;}};
  const initialFilters=JSON.stringify(forcedFilters);
  let sendSseFrame: ((eventName: string, data: unknown) => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

      const authorized=()=>{
        const current=resolveEffectiveUiPrincipal(request,deps).principal,livePage=deps.uiStore.getPageById(page.id);
        return !((effectivePrincipal&&!deps.store.isPrincipalScopeCurrent(effectivePrincipal)) || currentFilters()!==initialFilters || !livePage?.enabled || JSON.stringify([livePage.accessMode,livePage.allowedUsers,livePage.allowedRoles,livePage.forcedFilters,livePage.viewId])!==JSON.stringify([page.accessMode,page.allowedUsers,page.allowedRoles,page.forcedFilters,page.viewId]) || (effectivePrincipal && (!current || !canAccessUiPage(current,livePage,'read') || !canAccessUiPage(current,livePage,'events'))));
      };
      authorizedStream=authorized;
      output=new BoundedSseQueue(controller,authorized,()=>cleanup(),256*1024);
      const sendFrame = (eventName: string, data: unknown) => {
        if (closed) return;
        const current=resolveEffectiveUiPrincipal(request,deps).principal;
        const livePage=deps.uiStore.getPageById(page.id);
        if(!authorized()) {try{controller.error(new Error('Acceso revocado.'));}finally{cleanup();}return;}
        try {
          const chunk=encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
          output!.write(chunk);
        } catch {
          cleanup();
        }
      };
      sendSseFrame = sendFrame;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribeFn?.();
        request.signal?.removeEventListener('abort', cleanup);
        try {
          output?.close();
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
    pull(){output?.pull();},
    cancel(){output?.cancel();cleanupFn?.();},
  }, {highWaterMark:0});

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
  try {
    return await handleUiRequestInternal(request, deps);
  } catch (err) {
    const isHtmx = request.headers.get('hx-request') === 'true';
    const urlPath = (() => {
      try {
        return new URL(request.url).pathname;
      } catch {
        return '';
      }
    })();
    const matchedSlug = /^\/app\/([^/]+)\/records(?:\/[^/]+)?$/.exec(urlPath)?.[1];
    let targetPageType: string | undefined;
    if (matchedSlug) {
      try {
        targetPageType = deps.uiStore.getPageBySlug(decodeURIComponent(matchedSlug))?.type;
      } catch {
        targetPageType = undefined;
      }
    }
    const isFormMutation = isHtmx && targetPageType === 'form';
    const isViewMutation = isHtmx && Boolean(matchedSlug) && !isFormMutation;

    if (err instanceof UiHttpError) {
      if (isFormMutation) {
        return htmlResponse(renderFormFeedback({ ok: false, message: err.message }), err.status);
      }
      return isViewMutation
        ? viewMutationErrorResponse(request, err.title ?? 'Error UI', err.message, err.status)
        : errorHtmlResponse(err.title ?? 'Error UI', err.message, err.status);
    }
    if (err instanceof URIError) {
      return errorHtmlResponse('Ruta inválida', 'La URL contiene caracteres mal codificados.', 400);
    }
    if (err instanceof Error && /no existe/i.test(err.message)) {
      if (isFormMutation) {
        return htmlResponse(renderFormFeedback({ ok: false, message: err.message }), 404);
      }
      return isViewMutation
        ? viewMutationErrorResponse(request, 'No encontrado', err.message, 404)
        : errorHtmlResponse('No encontrado', err.message, 404);
    }
    if (isFormMutation) {
      return htmlResponse(
        renderFormFeedback({ ok: false, message: 'No se pudo procesar el envío del formulario.' }),
        500,
      );
    }
    return isViewMutation
      ? viewMutationErrorResponse(request, 'Error interno', 'No se pudo procesar la operación en la UI.', 500)
      : errorHtmlResponse('Error interno', 'Ocurrió un error al procesar la petición UI.', 500);
  }
}

async function handleUiRequestInternal(request: Request, deps: UiRouterDeps): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  // Consume the bounded body before resolving credentials and current page policy.
  // Mutation handlers below remain synchronous from authorization through commit.
  const submittedFields=['POST','PATCH','PUT','DELETE'].includes(method)?await parseRequestFields(request):undefined;
  const basePath = resolveUiBasePath(request);
  if(url.pathname==='/app/assets/live.js'&&method==='GET')return new Response(htmxLiveClient,{headers:{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
  const csrfSecret = deps.uiStore.getCsrfSecret();
  const secure = isSecureRequest(request, url);
  const resolvedAuth = resolveEffectiveUiPrincipal(request, deps);
  const effectivePrincipal = resolvedAuth.principal;
  const csrfBinding = resolveCsrfBinding(resolvedAuth);
  const logoutCsrfToken = createCsrfToken(csrfSecret, '_logout', Date.now(), csrfBinding);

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
  let segments: string[];
  try {
    segments = subPath.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new UiHttpError(400, 'La URL contiene secuencias percent-encoded inválidas.', 'Ruta inválida');
  }
  if (segments.length === 0) {
    return errorHtmlResponse('No encontrado', 'Ruta UI inválida.', 404);
  }

  // GET / POST /app/_login
  if (segments.length === 1 && segments[0] === '_login') {
    if (method === 'GET') {
      const nextPath = sanitizeNextPath(url.searchParams.get('next'), basePath);
      if (effectivePrincipal) {
        return new Response('', {
          status: 302,
          headers: {
            ...SECURITY_HEADERS,
            location: nextPath,
          },
        });
      }
      const csrfToken = createCsrfToken(csrfSecret, '_login');
      return htmlResponse(renderLoginPage({ basePath, csrfToken, nextPath }));
    }

    if (method === 'POST') {
      assertSameOriginMutation(request, url);
      const rawBody = submittedFields!;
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

      const loginRateKey = getRateClientKey(request, deps, 'login');
      if (!checkRateLimitCount(loginRateKey, 20)) {
        return htmlResponse(
          renderLoginPage({
            basePath,
            csrfToken: createCsrfToken(csrfSecret, '_login'),
            nextPath,
            errorMessage: 'Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.',
          }),
          429,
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
        const userP = await deps.authStore.authenticatePasswordAsync(rawUsername, rawPassword);
        if (userP) {
          sessionPrincipalType = 'user';
          sessionUserId = userP.id;
        }
      }

      if (!sessionPrincipalType) {
        recordRateLimitHit(loginRateKey, 300_000);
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
        secretFp: sessionPrincipalType === 'root' ? deps.getRootSecretFingerprint?.() : undefined,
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
    assertSameOriginMutation(request, url);
    const rawBody = submittedFields!;
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);

    if (!verifyCsrfToken(csrfSecret, '_logout', submittedCsrf, Date.now(), csrfBinding)) {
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

    const csrfToken = createCsrfToken(csrfSecret, page.slug, Date.now(), csrfBinding);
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
    const loaded = loadPageRecords(deps, page, effectivePrincipal, { searchQuery, limit, offset });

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
        viewVisibleFields: loaded.viewVisibleFields,
        writableFieldNames: loaded.writableFieldNames,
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

    const csrfToken = createCsrfToken(csrfSecret, page.slug, Date.now(), csrfBinding);
    const searchQuery = url.searchParams.get('q') ?? '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') ?? page.pageSize) || page.pageSize, 100));
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
    const loaded = loadPageRecords(deps, page, effectivePrincipal, { searchQuery, limit, offset });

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
        principal: effectivePrincipal,
        viewVisibleFields: loaded.viewVisibleFields,
        writableFieldNames: loaded.writableFieldNames,
        airtable: deps.airtable,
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

      assertSameOriginMutation(request, url);
      if (page.accessMode === 'public_submit') {
        const submitRateKey = getRateClientKey(request, deps, `submit:${page.slug}`);
        if (!checkRateLimitCount(submitRateKey, 30)) {
          return htmlResponse(
            renderFormFeedback({
              ok: false,
              message: 'Demasiados envíos en poco tiempo. Espera un minuto e inténtalo de nuevo.',
            }),
            429,
          );
        }
        recordRateLimitHit(submitRateKey, 60_000);
      }

      const rawBody = submittedFields!;
      const csrfHeader = request.headers.get('x-csrf-token')?.trim();
      const submittedCsrf =
        csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);

      if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf, Date.now(), csrfBinding)) {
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
        const isHtmx = request.headers.get('hx-request') === 'true';
        if (page.redirectUrl) {
          if (isHtmx) {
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
          page.redirectUrl && !isHtmx ? 303 : 201,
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
      return viewMutationErrorResponse(
        request,
        'Operación no permitida',
        'Esta vista no admite creación de registros.',
        403,
      );
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'create')) {
      return viewMutationErrorResponse(request, 'Acceso denegado', 'Sin permiso de creación.', 403);
    }
    assertSameOriginMutation(request, url);

    const rawBody = submittedFields!;
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf, Date.now(), csrfBinding)) {
      return viewMutationErrorResponse(request, 'CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const table = deps.airtable.getTable(page.baseId, page.tableSlug);
    const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
    const combinedFilters = [...(view?.filters ?? []), ...page.forcedFilters];
    const writableNames = resolveViewWritableFields(
      table,
      page,
      combinedFilters,
      view?.visibleFields,
    );
    const fromForm = !(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
    try {
      const payload = buildAllowedPayloadFromSubmission({
        rawBody,
        table,
        allowedFieldNames: writableNames,
        fromForm,
        includeAbsentCheckboxes: fromForm,
      });
      deps.airtable.createRecord(page.baseId, page.tableSlug, {
        ...payload,
        ...extractForcedEqualityDefaults(combinedFilters),
      });
    } catch (err) {
      return viewMutationErrorResponse(
        request,
        'Error de validación',
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug, Date.now(), csrfBinding);
    const loaded = loadPageRecords(deps, page, effectivePrincipal, {
      searchQuery: '',
      limit: page.pageSize,
      offset: 0,
    });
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
        principal: effectivePrincipal,
        viewVisibleFields: loaded.viewVisibleFields,
        writableFieldNames: loaded.writableFieldNames,
        airtable: deps.airtable,
      }),
      201,
    );
  }

  // PATCH /app/:slug/records/:id
  if ((method === 'PATCH' || method === 'PUT') && segments.length === 3 && segments[1] === 'records') {
    if (page.type === 'form' || page.accessMode !== 'authenticated' || !page.allowUpdate) {
      return viewMutationErrorResponse(
        request,
        'Operación no permitida',
        'Esta vista no admite edición.',
        403,
      );
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'update')) {
      return viewMutationErrorResponse(request, 'Acceso denegado', 'Sin permiso de actualización.', 403);
    }
    assertSameOriginMutation(request, url);

    const rawBody = submittedFields!;
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader || (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined);
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf, Date.now(), csrfBinding)) {
      return viewMutationErrorResponse(request, 'CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const rawId = segments[2];
    const rowId: string | number = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
    const existing = deps.airtable.getRecord(page.baseId, page.tableSlug, rowId);
    const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
    const combinedFilters = [...(view?.filters ?? []), ...page.forcedFilters];
    if (!existing || (combinedFilters.length > 0 && !matchesAllFilters(existing, combinedFilters))) {
      return viewMutationErrorResponse(
        request,
        'No encontrado',
        'El registro no existe o no pertenece al alcance de esta vista.',
        404,
      );
    }

    const table = deps.airtable.getTable(page.baseId, page.tableSlug);
    const writableNames = resolveViewWritableFields(
      table,
      page,
      combinedFilters,
      view?.visibleFields,
    );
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
      return viewMutationErrorResponse(
        request,
        'Error al actualizar',
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug, Date.now(), csrfBinding);
    const loaded = loadPageRecords(deps, page, effectivePrincipal, {
      searchQuery: '',
      limit: page.pageSize,
      offset: 0,
    });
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
        principal: effectivePrincipal,
        viewVisibleFields: loaded.viewVisibleFields,
        writableFieldNames: loaded.writableFieldNames,
        airtable: deps.airtable,
      }),
    );
  }

  // DELETE /app/:slug/records/:id
  if (method === 'DELETE' && segments.length === 3 && segments[1] === 'records') {
    if (page.type === 'form' || page.accessMode !== 'authenticated' || !page.allowDelete) {
      return viewMutationErrorResponse(
        request,
        'Operación no permitida',
        'Esta vista no admite borrado.',
        403,
      );
    }
    if (!effectivePrincipal) {
      return errorHtmlResponse('Autenticación requerida', 'Se requiere iniciar sesión o Bearer token.', 401, {
        'www-authenticate': 'Bearer',
      });
    }
    if (!canAccessUiPage(effectivePrincipal, page, 'delete')) {
      return viewMutationErrorResponse(request, 'Acceso denegado', 'Sin permiso de borrado.', 403);
    }
    assertSameOriginMutation(request, url);

    const rawBody = submittedFields!;
    const csrfHeader = request.headers.get('x-csrf-token')?.trim();
    const submittedCsrf =
      csrfHeader ||
      (typeof rawBody._csrf === 'string' ? rawBody._csrf.trim() : undefined) ||
      url.searchParams.get('_csrf')?.trim();
    if (!verifyCsrfToken(csrfSecret, page.slug, submittedCsrf, Date.now(), csrfBinding)) {
      return viewMutationErrorResponse(request, 'CSRF inválido', 'Token CSRF inválido o expirado.', 403);
    }

    const rawId = segments[2];
    const rowId: string | number = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
    const existing = deps.airtable.getRecord(page.baseId, page.tableSlug, rowId);
    const view = page.viewId ? deps.airtable.getView(page.viewId) : null;
    const combinedFilters = [...(view?.filters ?? []), ...page.forcedFilters];
    if (!existing || (combinedFilters.length > 0 && !matchesAllFilters(existing, combinedFilters))) {
      return viewMutationErrorResponse(
        request,
        'No encontrado',
        'El registro no existe o no pertenece al alcance de esta vista.',
        404,
      );
    }

    const delRes = deps.airtable.deleteRecord(page.baseId, page.tableSlug, rowId);
    if (!delRes.deleted) {
      return viewMutationErrorResponse(request, 'No encontrado', 'El registro ya no existe.', 404);
    }

    const csrfToken = createCsrfToken(csrfSecret, page.slug, Date.now(), csrfBinding);
    const loaded = loadPageRecords(deps, page, effectivePrincipal, {
      searchQuery: '',
      limit: page.pageSize,
      offset: 0,
    });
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
        principal: effectivePrincipal,
        viewVisibleFields: loaded.viewVisibleFields,
        writableFieldNames: loaded.writableFieldNames,
        airtable: deps.airtable,
      }),
    );
  }

  return errorHtmlResponse('No encontrado', `Endpoint UI no encontrado: ${method} ${url.pathname}`, 404);
}
