import {hasUnrestrictedTableScope} from '../auth/authTypes.js';
import {BoundedSseQueue} from '../events/boundedSse.js';
import { publicAutomationValue } from '../airtable/publicAutomation.js';
import { ZodError } from 'zod';
import {
  CrudOperationSchema,
  decodeCursor,
  encodeCursor,
  FilterConditionSchema,
  FilterOperatorSchema,
  type CrudOperation,
  type EventOccurrence,
  type FilterCondition,
  type OrderBy,
} from '../types.js';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import {
  assertImportBasePermissions,
  BaseSnapshotImportModeSchema,
  exportBaseSnapshot,
  importBaseSnapshot,
  parseBaseSnapshot,
} from '../airtable/baseSnapshot.js';
import type { UiStore } from '../ui/uiStore.js';
import { TooManyStreamListenersError, type EventHub } from '../events/eventHub.js';
import {
  assertPermission,
  canPerform,
  canReadPhysicalTable,
  type AuthPrincipal,
} from '../auth/authTypes.js';

export const MAX_API_BODY_BYTES = 1_048_576;
export const MAX_IMPORT_API_BODY_BYTES = 5_242_880;

export interface RestApiDeps {
  store: SqliteStoreCore;
  airtable: AirtableEngine;
  hub: EventHub;
  principal: AuthPrincipal;
  uiStore?: UiStore;
}

export class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code = 'API_ERROR',
  ) {
    super(message);
  }
}

const DEFAULT_API_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function apiJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(publicAutomationValue(data), null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...DEFAULT_API_HEADERS,
    },
  });
}

function mapErrorToResponse(err: unknown): Response {
  if (err instanceof ApiHttpError) {
    return apiJson({ ok: false, error: err.code, message: err.message }, err.status);
  }
  if (err instanceof TooManyStreamListenersError) {
    return apiJson({ ok: false, error: 'TooManyRequests', message: err.message }, 429);
  }
  if (err instanceof URIError) {
    return apiJson({ ok: false, error: 'BadRequest', message: 'URL mal codificada.' }, 400);
  }
  if (err instanceof ZodError || (err instanceof Error && err.name === 'ZodError' && 'issues' in err)) {
    const issues = (err as { issues: Array<{ message: string }> }).issues;
    return apiJson(
      {
        ok: false,
        error: 'ValidationError',
        message: issues.map((i) => i.message).join(' '),
      },
      400,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('Permiso denegado:')) {
    return apiJson({ ok: false, error: 'Forbidden', message }, 403);
  }
  if (
    /no existe|does not exist|not found|no se encontr/i.test(message) &&
    !/sql/i.test(message)
  ) {
    return apiJson({ ok: false, error: 'NotFound', message }, 404);
  }
  if (/unique constraint failed|ya existe/i.test(message)) {
    return apiJson({ ok: false, error: 'Conflict', message }, 409);
  }
  if (/^SQLITE_|database is locked|disk i\/o/i.test(message)) {
    return apiJson(
      { ok: false, error: 'InternalError', message: 'Error interno al procesar la petición.' },
      500,
    );
  }
  return apiJson({ ok: false, error: 'BadRequest', message }, 400);
}

function parseScalarFilterValue(raw: string): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw !== '' && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  return raw;
}

export function parseFilterParam(raw: string): FilterCondition {
  const firstColon = raw.indexOf(':');
  if (firstColon <= 0) {
    throw new ApiHttpError(
      400,
      `Filtro inválido "${raw}". Usa "columna:operador:valor" o "columna:is_null".`,
      'InvalidFilter',
    );
  }
  const column = raw.slice(0, firstColon).trim();
  if (!column) {
    throw new ApiHttpError(400, `Filtro inválido "${raw}": falta nombre de columna.`, 'InvalidFilter');
  }
  const rest = raw.slice(firstColon + 1);
  const secondColon = rest.indexOf(':');
  const rawOp = (secondColon === -1 ? rest : rest.slice(0, secondColon)).trim();
  const operator = FilterOperatorSchema.parse(rawOp);

  if (operator === 'is_null' || operator === 'is_not_null') {
    return { column, operator };
  }
  if (secondColon === -1) {
    throw new ApiHttpError(
      400,
      `El operador "${operator}" requiere valor ("columna:${operator}:valor").`,
      'InvalidFilter',
    );
  }
  const rawValue = rest.slice(secondColon + 1);
  if (operator === 'in' || operator === 'not_in') {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new ApiHttpError(400, `Valor "${operator}" contiene JSON inválido.`, 'InvalidFilter');
      }
      if (!Array.isArray(parsed)) {
        throw new ApiHttpError(400, `Valor "${operator}" debe ser arreglo JSON.`, 'InvalidFilter');
      }
      if (parsed.length > 500) {
        throw new ApiHttpError(400, `Valor "${operator}" excede 500 elementos.`, 'InvalidFilter');
      }
      return { column, operator, value: parsed };
    }
    const items =
      trimmed === '' ? [] : trimmed.split(',').map((item) => parseScalarFilterValue(item.trim()));
    if (items.length > 500) {
      throw new ApiHttpError(400, `Valor "${operator}" excede 500 elementos.`, 'InvalidFilter');
    }
    return { column, operator, value: items };
  }
  return { column, operator, value: parseScalarFilterValue(rawValue) };
}

export function parseApiFilters(url: URL): FilterCondition[] {
  const out: FilterCondition[] = [];
  for (const single of url.searchParams.getAll('filter')) {
    if (single.trim() !== '') {
      out.push(parseFilterParam(single));
    }
  }
  const jsonFilters = url.searchParams.get('filters');
  if (jsonFilters && jsonFilters.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonFilters);
    } catch {
      throw new ApiHttpError(400, 'El parámetro "filters" debe ser JSON válido.', 'InvalidFilter');
    }
    const validated = FilterConditionSchema.array().parse(parsed);
    for (const cond of validated) {
      if (
        (cond.operator === 'in' || cond.operator === 'not_in') &&
        Array.isArray(cond.value) &&
        cond.value.length > 500
      ) {
        throw new ApiHttpError(
          400,
          `El operador "${cond.operator}" en "filters" excede 500 elementos.`,
          'InvalidFilter',
        );
      }
    }
    out.push(...validated);
  }
  return out;
}

export function parseApiSorts(url: URL): OrderBy[] {
  const out: OrderBy[] = [];
  const rawSort = url.searchParams.get('sort');
  if (rawSort) {
    for (const part of rawSort.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('-')) {
        const col = trimmed.slice(1).trim();
        if (col) out.push({ column: col, direction: 'desc' });
      } else if (trimmed.startsWith('+')) {
        const col = trimmed.slice(1).trim();
        if (col) out.push({ column: col, direction: 'asc' });
      } else {
        out.push({ column: trimmed, direction: 'asc' });
      }
    }
  }
  return out;
}

export function parsePagination(url: URL): {
  limit: number;
  offset: number;
  expandLinks: boolean;
  visibleFields?: string[];
} {
  const rawLimit = url.searchParams.get('limit');
  const rawOffset = url.searchParams.get('offset');
  let limit = 50;
  let offset = 0;

  if (rawLimit !== null) {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new ApiHttpError(400, 'Parámetro "limit" debe ser entero entre 1 y 1000.', 'BadQuery');
    }
    limit = n;
  }
  if (rawOffset !== null) {
    const n = Number(rawOffset);
    if (!Number.isInteger(n) || n < 0) {
      throw new ApiHttpError(400, 'Parámetro "offset" debe ser entero >= 0.', 'BadQuery');
    }
    offset = n;
  }

  const rawExpand = url.searchParams.get('expandLinks');
  const expandLinks = rawExpand === 'true' || rawExpand === '1';

  const rawFields = url.searchParams.get('fields');
  const visibleFields = rawFields
    ? rawFields
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  return { limit, offset, expandLinks, visibleFields };
}

export async function readApiJsonBody(
  request: Request,
  maxBytes = MAX_API_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ApiHttpError(
        413,
        `El cuerpo excede ${Math.round(maxBytes / 1024)} KB.`,
        'PayloadTooLarge',
      );
    }
  }
  let text = '';
  if (request.body) {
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
            throw new ApiHttpError(
              413,
              `El cuerpo excede ${Math.round(maxBytes / 1024)} KB.`,
              'PayloadTooLarge',
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
      .toString('utf8')
      .trim();
  }
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiHttpError(400, 'Cuerpo JSON inválido.', 'InvalidJson');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiHttpError(400, 'El cuerpo JSON debe ser un objeto.', 'InvalidJson');
  }
  return parsed as Record<string, unknown>;
}

function extractRecordData(body: Record<string, unknown>): {
  data: Record<string, unknown>;
  expandLinks?: boolean;
} {
  if (Object.prototype.hasOwnProperty.call(body, 'data')) {
    if (typeof body.data !== 'object' || body.data === null || Array.isArray(body.data)) {
      throw new ApiHttpError(400, 'El campo "data" debe ser un objeto JSON.', 'BadRequest');
    }
    return {
      data: body.data as Record<string, unknown>,
      expandLinks: typeof body.expandLinks === 'boolean' ? body.expandLinks : undefined,
    };
  }
  return { data: body };
}

function assertRestExpandLinks(
  airtable: AirtableEngine,
  principal: AuthPrincipal,
  baseId: string,
  tableSlug: string,
  expandLinks?: boolean,
): void {
  for (const target of airtable.getLinkTargets(baseId, tableSlug, Boolean(expandLinks))) {
    assertPermission(principal, 'read', target);
  }
}

function parseRecordIdParam(raw: string): string | number {
  const decoded = decodeURIComponent(raw);
  if (/^\d+$/.test(decoded)) {
    const n = Number(decoded);
    if (Number.isSafeInteger(n)) return n;
  }
  return decoded;
}

const API_BASE_PATH_HEADER_RE = /^(?:\/w\/[A-Za-z0-9_-]{1,64})?\/api\/v1$/;

function resolveApiBasePath(request: Request): string {
  const header = request.headers.get('x-api-base-path')?.trim();
  if (header && API_BASE_PATH_HEADER_RE.test(header)) {
    return header;
  }
  return '/api/v1';
}

function buildOpenApiSpec(origin: string, basePath = '/api/v1') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'AgentBase REST & SSE API',
      version: '1.0.0',
      description:
        'API REST y SSE de AgentBase para consumir datos, snapshots, vistas y eventos en tiempo real desde frontends headless u otros clientes, bajo el mismo control RBAC que el servidor MCP.',
    },
    servers: [{ url: `${origin}${basePath}` }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Token raíz MCP_API_TOKEN o token de agente mcp_u_...',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/me': { get: { summary: 'Identidad y permisos efectivos del token conectado' } },
      '/openapi.json': { get: { summary: 'Especificación OpenAPI 3.1' } },
      '/bases': { get: { summary: 'Listar bases lógicas visibles' } },
      '/bases/{baseId}': {
        get: {
          summary: 'Esquema completo de base (tablas, vistas)',
          parameters: [{ name: 'baseId', in: 'path', required: true, schema: { type: 'string' } }],
        },
      },
      '/bases/{baseId}/export': {
        get: {
          summary: 'Exportar snapshot JSON completo de base (?includeData=true&includeViews=true&includeAutomations=true&includeComments=false&includeUiPages=false&tables=a,b&download=1)',
          parameters: [
            { name: 'baseId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'includeData', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'includeViews', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'includeAutomations', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'includeComments', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'includeUiPages', in: 'query', required: false, schema: { type: 'boolean' } },
            { name: 'tables', in: 'query', required: false, schema: { type: 'string' } },
          ],
        },
      },
      '/bases/{baseId}/import': {
        post: {
          summary: 'Importar o clonar snapshot BaseSnapshot v1.0 en la base destino (create_new, merge, replace, dryRun)',
          parameters: [{ name: 'baseId', in: 'path', required: true, schema: { type: 'string' } }],
        },
      },
      '/bases/{baseId}/search': {
        get: {
          summary: 'Búsqueda full-text por base o tabla (?q=...)',
          parameters: [
            { name: 'baseId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'table', in: 'query', required: false, schema: { type: 'string' } },
          ],
        },
      },
      '/bases/{baseId}/tables/{table}/records': {
        get: { summary: 'Consultar registros (?filter=col:op:val&sort=-col&limit=50&offset=0&fields=a,b&expandLinks=true)' },
        post: { summary: 'Crear registro tipado' },
      },
      '/bases/{baseId}/tables/{table}/records/{id}': {
        get: { summary: 'Obtener registro por ID' },
        patch: { summary: 'Actualizar registro por ID' },
        put: { summary: 'Reemplazar/actualizar campos del registro por ID' },
        delete: { summary: 'Eliminar registro por ID' },
      },
      '/bases/{baseId}/tables/{table}/upsert': { post: { summary: 'Upsert por matchFields' } },
      '/bases/{baseId}/tables/{table}/export': { get: { summary: 'Exportar tabla/vista (?format=json|csv)' } },
      '/bases/{baseId}/tables/{table}/records/{id}/comments': {
        get: { summary: 'Listar comentarios del registro' },
        post: { summary: 'Agregar comentario al registro' },
      },
      '/views': { get: { summary: 'Listar vistas guardadas (?baseId=&table=)' } },
      '/views/{viewId}/records': { get: { summary: 'Consultar vista guardada (grid/kanban/list)' } },
      '/tables': { get: { summary: 'Listar tablas SQLite físicas visibles' } },
      '/tables/{table}': { get: { summary: 'Esquema de tabla SQLite física' } },
      '/tables/{table}/records': {
        get: { summary: 'Consultar registros SQLite' },
        post: { summary: 'Crear registro SQLite' },
      },
      '/tables/{table}/records/{id}': {
        get: { summary: 'Obtener registro SQLite por ID' },
        patch: { summary: 'Actualizar registro SQLite por ID' },
        put: { summary: 'Actualizar registro SQLite por ID' },
        delete: { summary: 'Eliminar registro SQLite por ID' },
      },
      '/events': { get: { summary: 'Consultar historial de eventos (?table=&cursor=&limit=)' } },
      '/events/stream': {
        get: { summary: 'Stream SSE en tiempo real (?table=*&ops=create,update,delete&cursor=&heartbeatMs=)' },
      },
    },
  };
}

function handleRestSseStream(request: Request, url: URL, deps: RestApiDeps): Response {
  const { store, hub, principal } = deps;
  const table = url.searchParams.get('table')?.trim() || '*';
  if (table !== '*') {
    assertPermission(principal, 'events', { physicalTable: table });
    assertPermission(principal, 'read', { physicalTable: table });
  } else {
    assertPermission(principal, 'events');
  }

  const rawOps = url.searchParams.get('ops') ?? url.searchParams.get('operations');
  const operations: CrudOperation[] = rawOps
    ? rawOps
        .split(',')
        .map((s) => CrudOperationSchema.parse(s.trim()))
    : ['create', 'update', 'delete'];

  const filters = parseApiFilters(url);
  const rawChanged = url.searchParams.get('changedFields');
  const changedFields = rawChanged
    ? rawChanged
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const cursor =
    url.searchParams.get('cursor') ??
    request.headers.get('last-event-id') ??
    undefined;

  const rawHb = url.searchParams.get('heartbeatMs');
  let heartbeatMs = 15_000;
  if (rawHb !== null && rawHb.trim() !== '') {
    const parsedHb = Number(rawHb);
    if (Number.isFinite(parsedHb) && parsedHb >= 0) {
      heartbeatMs = parsedHb === 0 ? 0 : Math.max(1_000, Math.min(60_000, Math.trunc(parsedHb)));
    }
  }

  const encoder = new TextEncoder();
  let cleanupFn: (() => void) | undefined;
  let output:BoundedSseQueue|undefined;
  let lastSeq = cursor ? store.decodeEventCursor(cursor,{principal,table,operations,filters,changedFields}) : store.getLatestSeq();
  let latestCursor = cursor ?? store.encodeEventCursor(lastSeq,{principal,table,operations,filters,changedFields});
  let replaying = true;
  const pendingLive: EventOccurrence[] = [];
  let sendFrameRef: ((eventName: string, payload: unknown, id?: string) => void) | undefined;

  const emitIfAllowed = (occurrence: EventOccurrence) => {
    if(!store.isPrincipalScopeCurrent(principal)){output?.abort();return;}
    if(occurrence.volatile){
      const p=store.currentPrincipal(principal);if(p&&canPerform(p,'read',{physicalTable:occurrence.data.table})&&canPerform(p,'events',{physicalTable:occurrence.data.table}))sendFrameRef?.('alert',store.presentEventOccurrence(occurrence,{principal:p,table,operations,filters,changedFields}));
      return;
    }
    const occSeq = decodeCursor(occurrence.cursor);
    if (occSeq <= lastSeq) return;
    lastSeq = occSeq;
    const current=store.currentPrincipal(principal);
    if (!current) {output?.abort();return;}
    if (canReadPhysicalTable(current, occurrence.data.table) && canPerform(current,'events',{physicalTable:occurrence.data.table})) {
      const visible=store.presentEventOccurrence(occurrence,{principal,table,operations,filters,changedFields});
      latestCursor = visible.cursor;
      sendFrameRef?.('db_event', visible, visible.cursor);
    }
  };

  // Acquire listener before building the ReadableStream so capacity limits fail fast as HTTP 429
  const unsubscribe = hub.addStreamListener(
    {
      table,
      operations,
      filters,
      changedFields,
      matchTarget: 'any',
    },
    (occurrence) => {
      if (replaying) {
        if (pendingLive.length < 2_000) {
          pendingLive.push(occurrence);
        }
        return;
      }
      emitIfAllowed(occurrence);
    },
  );

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      const authorized=()=>{const p=store.currentPrincipal(principal);return !!p&&store.isPrincipalScopeCurrent(principal)&&canPerform(p,'events',table==='*'?undefined:{physicalTable:table})&&(table==='*'||canPerform(p,'read',{physicalTable:table}));};
      output=new BoundedSseQueue(controller,authorized,()=>cleanup());

      const sendFrame = (eventName: string, payload: unknown, id?: string) => {
        if (closed) return;
        const current=store.currentPrincipal(principal);
        if(!current || !store.isPrincipalScopeCurrent(principal) || !canPerform(current,'events',table==='*'?undefined:{physicalTable:table}) || (table!=='*'&&!canPerform(current,'read',{physicalTable:table}))) {try{controller.error(new Error('Credencial revocada o expirada.'));}finally{cleanup();}return;}
        const lines: string[] = [];
        if (id) lines.push(`id: ${id}`);
        lines.push(`event: ${eventName}`);
        lines.push(`data: ${JSON.stringify(payload)}`);
        lines.push('', '');
        try {
          const chunk=encoder.encode(lines.join('\n'));
          const occurrence=eventName==='db_event'?payload as EventOccurrence:undefined;
          output!.write(chunk,()=>{const p=store.currentPrincipal(principal);return !occurrence||!!p&&canPerform(p,'read',{physicalTable:occurrence.data.table})&&canPerform(p,'events',{physicalTable:occurrence.data.table});});
        } catch {
          cleanup();
        }
      };
      sendFrameRef = sendFrame;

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
          output?.close();
        } catch {
          // Stream already closed
        }
      };
      cleanupFn = cleanup;

      sendFrame('active', { table, operations, cursor: latestCursor }, latestCursor);

      if (cursor) {
        let replayCursor = cursor;
        for (let batchIdx = 0; batchIdx < 10 && !closed; batchIdx++) {
          const backlog = store.pollEvents({
            principal:store.currentPrincipal(principal)??principal,
            table,
            operations,
            filters,
            changedFields,
            cursor: replayCursor,
            limit: 200,
          });
          for (const occ of backlog.occurrences) {
            emitIfAllowed(occ);
          }
          latestCursor=backlog.cursor;
          lastSeq=store.decodeEventCursor(backlog.cursor,{principal,table,operations,filters,changedFields});
          if (batchIdx === 9 && backlog.hasMore) {
            sendFrame('truncated', { cursor: latestCursor }, latestCursor);
            cleanup();
            return;
          }
          if (!backlog.hasMore || backlog.cursor === replayCursor) {
            break;
          }
          replayCursor = backlog.cursor;
        }
      }

      if(cursor&&latestCursor!==cursor)sendFrame('checkpoint',{cursor:latestCursor},latestCursor);
      for (const occ of pendingLive) {
        emitIfAllowed(occ);
      }
      pendingLive.length = 0;
      replaying = false;

      if (heartbeatMs > 0 && !closed) {
        heartbeatTimer = setInterval(() => {
          sendFrame('heartbeat', { cursor: latestCursor });
        }, heartbeatMs);
      }

      request.signal?.addEventListener('abort', cleanup, { once: true });
    },
    pull(){output?.pull();},
    cancel() {output?.cancel();cleanupFn?.();},
  }, {highWaterMark:0});

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    },
  });
}

export async function handleRestApiRequest(
  request: Request,
  deps: RestApiDeps,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const { store, airtable, principal } = deps;
    if(!store.isPrincipalScopeCurrent(principal))throw new ApiHttpError(401,'La credencial o su alcance cambió durante la petición.');
    const readAuthorizedBody=async(maxBytes?:number)=>{const body=await readApiJsonBody(request,maxBytes);if(!store.isPrincipalScopeCurrent(principal))throw new ApiHttpError(401,'La credencial o su alcance cambió durante la petición.');return body;};

    const rawSubPath = url.pathname.replace(/^\/api\/v1/, '') || '/';
    const segments = rawSubPath
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));

    // GET /api/v1/me
    if (method === 'GET' && segments.length === 1 && segments[0] === 'me') {
      return apiJson({
        principal: {
          id: principal.id,
          name: principal.name,
          role: principal.role,
          isRootAdmin: principal.isRootAdmin,
          permissions: principal.permissions,
        },
      });
    }

    // GET /api/v1/openapi.json
    if (method === 'GET' && segments.length === 1 && segments[0] === 'openapi.json') {
      return apiJson(buildOpenApiSpec(url.origin, resolveApiBasePath(request)));
    }

    // GET /api/v1/events/stream (SSE en vivo)
    if (
      method === 'GET' &&
      segments.length === 2 &&
      segments[0] === 'events' &&
      segments[1] === 'stream'
    ) {
      return handleRestSseStream(request, url, deps);
    }

    // GET /api/v1/events
    if (method === 'GET' && segments.length === 1 && segments[0] === 'events') {
      const table = url.searchParams.get('table')?.trim() || '*';
      if (table !== '*') {
        assertPermission(principal, 'events', { physicalTable: table });
        assertPermission(principal, 'read', { physicalTable: table });
      } else {
        assertPermission(principal, 'events');
      }
      const { limit } = parsePagination(url);
      const cursor = url.searchParams.get('cursor') ?? undefined;
      const filters = parseApiFilters(url);
      const rawOps = url.searchParams.get('ops');
      const operations = rawOps
        ? rawOps.split(',').map((s) => CrudOperationSchema.parse(s.trim()))
        : undefined;

      const polled = store.pollEvents({
        principal,
        table,
        operations,
        filters,
        cursor,
        limit: Math.min(limit, 500),
        ack: false,
      });
      const occurrences = polled.occurrences.filter((o) =>
        canReadPhysicalTable(principal, o.data.table) && canPerform(principal,'events',{physicalTable:o.data.table}),
      );
      const safeCursor = polled.cursor;
      return apiJson({
        occurrences:occurrences.map(event=>store.presentEventOccurrence(event,{principal,table,operations,filters})),
        cursor: safeCursor,
        hasMore: polled.hasMore,
        truncated: polled.truncated,
      });
    }

    // =========================================================================
    // Vistas Guardadas: /api/v1/views & /api/v1/views/:viewId/records
    // =========================================================================

    if (method === 'GET' && segments.length === 1 && segments[0] === 'views') {
      const baseId = url.searchParams.get('baseId')?.trim() || undefined;
      const table = url.searchParams.get('table')?.trim() || undefined;
      if (baseId && table) {
        assertPermission(principal, 'read', { baseId, table });
      } else if (baseId) {
        assertPermission(principal, 'read', { baseId });
      }
      const views = airtable
        .listViews(baseId, table)
        .filter((v) => canPerform(principal, 'read', { baseId: v.baseId, table: v.tableSlug }));
      return apiJson({ views });
    }

    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'views' &&
      segments[2] === 'records'
    ) {
      const viewId = segments[1];
      const view = airtable.getView(viewId);
      if (!view) {
        assertPermission(principal, 'read');
        return apiJson({ ok: false, error: 'NotFound', message: `La vista "${viewId}" no existe.` }, 404);
      }
      assertPermission(principal, 'read', { baseId: view.baseId, table: view.tableSlug });
      const { limit, offset, expandLinks } = parsePagination(url);
      assertRestExpandLinks(airtable, principal, view.baseId, view.tableSlug, expandLinks);
      return apiJson(airtable.queryView(viewId, { limit, offset, expandLinks }));
    }

    // =========================================================================
    // Bases & Tablas Airtable: /api/v1/bases/...
    // =========================================================================

    if (method === 'GET' && segments.length === 1 && segments[0] === 'bases') {
      const bases = airtable
        .listBases()
        .filter((b) => canPerform(principal, 'read', { baseId: b.id }));
      return apiJson({ bases });
    }

    if (segments[0] === 'bases' && segments.length >= 2) {
      const baseId = segments[1];

      // GET /api/v1/bases/:baseId
      if (method === 'GET' && segments.length === 2) {
        assertPermission(principal, 'read', { baseId });
        const schema = airtable.getBaseSchema(baseId);
        return apiJson({
          base: schema.base,
          tables: schema.tables.filter((t) =>
            canPerform(principal, 'read', { baseId, table: t.slug }),
          ),
          views: schema.views.filter((v) =>
            canPerform(principal, 'read', { baseId, table: v.tableSlug }),
          ),
          automations: canPerform(principal, 'automations', { baseId })
            ? schema.automations
            : [],
        });
      }

      // GET /api/v1/bases/:baseId/export
      if (method === 'GET' && segments.length === 3 && segments[2] === 'export') {
        assertPermission(principal, 'read', { baseId });
        const schema = airtable.getBaseSchema(baseId);
        const rawTables = url.searchParams.get('tables')?.trim();
        const selectedTables = rawTables
          ? rawTables
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        for (const t of selectedTables ?? schema.tables.map((tbl) => tbl.slug)) {
          assertPermission(principal, 'read', { baseId, table: t });
        }
        const parseBool = (param: string, fallback: boolean): boolean => {
          const val = url.searchParams.get(param);
          if (val === null) return fallback;
          return val !== 'false' && val !== '0';
        };
        const includeData = parseBool('includeData', true);
        const includeViews = parseBool('includeViews', true);
        const includeAutomations = parseBool('includeAutomations', true);
        const includeComments = parseBool('includeComments', false);
        const includeUiPages = parseBool('includeUiPages', false);
        const rawMax = Number(url.searchParams.get('maxRowsPerTable') ?? 10_000);
        const maxRowsPerTable = Number.isFinite(rawMax) ? Math.trunc(rawMax) : 10_000;

        if (includeAutomations) {
          assertPermission(principal, 'automations', { baseId });
        }

        const exported = exportBaseSnapshot(
          { airtable, uiStore: deps.uiStore },
          {
            baseId,
            tables: selectedTables,
            includeData,
            includeViews,
            includeAutomations,
            includeComments,
            includeUiPages,
            maxRowsPerTable,
          },
        );

        const download = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';
        if (download) {
          return new Response(JSON.stringify(exported.snapshot, null, 2), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="${baseId}-snapshot.json"`,
              ...DEFAULT_API_HEADERS,
            },
          });
        }
        return apiJson(exported);
      }

      // POST /api/v1/bases/:baseId/import
      if (method === 'POST' && segments.length === 3 && segments[2] === 'import') {
        const body = await readAuthorizedBody(MAX_IMPORT_API_BODY_BYTES);
        const rawSnapshot =
          Object.prototype.hasOwnProperty.call(body, 'snapshot')
            ? body.snapshot
            : body;
        if (
          typeof rawSnapshot !== 'string' &&
          (typeof rawSnapshot !== 'object' || rawSnapshot === null || Array.isArray(rawSnapshot))
        ) {
          throw new ApiHttpError(
            400,
            'El cuerpo debe contener un objeto BaseSnapshot v1.0 válido en "snapshot" o en la raíz.',
            'BadRequest',
          );
        }
        const parsedSnapshot = parseBaseSnapshot(
          rawSnapshot as string | Record<string, unknown>,
        );
        const mode = BaseSnapshotImportModeSchema.parse(
          typeof body.mode === 'string'
            ? body.mode
            : (url.searchParams.get('mode') ?? 'create_new'),
        );
        const readBool = (key: string, fallback: boolean): boolean => {
          if (typeof body[key] === 'boolean') return body[key] as boolean;
          const q = url.searchParams.get(key);
          if (q !== null) return q !== 'false' && q !== '0';
          return fallback;
        };
        const includeData = readBool('includeData', true);
        const includeViews = readBool('includeViews', true);
        const includeAutomations = readBool('includeAutomations', true);
        const includeComments = readBool('includeComments', true);
        const includeUiPages = readBool('includeUiPages', false);
        const dryRun = readBool('dryRun', false);
        const targetBaseName =
          typeof body.targetBaseName === 'string' ? body.targetBaseName : undefined;
        const uiSlugPrefix =
          typeof body.uiSlugPrefix === 'string' ? body.uiSlugPrefix : undefined;

        assertImportBasePermissions(principal, { airtable }, parsedSnapshot, {
          targetBaseId: baseId,
          mode,
          includeData,
          includeViews,
          includeAutomations,
          includeComments,
          includeUiPages,
        });

        const result = importBaseSnapshot(
          {
            airtable,
            uiStore: deps.uiStore,
            allowPrivateWebhooks: deps.hub.allowPrivateWebhooks,
          },
          {
            snapshot: parsedSnapshot,
            targetBaseId: baseId,
            targetBaseName,
            mode,
            includeData,
            includeViews,
            includeAutomations,
            includeComments,
            includeUiPages,
            uiSlugPrefix,
            dryRun,
          },
        );
        return apiJson(result, dryRun ? 200 : result.createdBase ? 201 : 200);
      }

      // GET /api/v1/bases/:baseId/search?q=...
      if (method === 'GET' && segments.length === 3 && segments[2] === 'search') {
        const q = url.searchParams.get('q')?.trim();
        if (!q) {
          return apiJson({ ok: false, error: 'BadRequest', message: 'Falta parámetro ?q=...' }, 400);
        }
        const tableSlug = url.searchParams.get('table')?.trim() || undefined;
        if (tableSlug) {
          assertPermission(principal, 'read', { baseId, table: tableSlug });
        } else {
          assertPermission(principal, 'read', { baseId });
        }
        const { limit } = parsePagination(url);
        const matches = airtable.searchRecords(baseId, q, {
          tableSlug,
          limit,
          filterTable: (t) => canPerform(principal, 'read', { baseId, table: t }),
        });
        return apiJson({ matches });
      }

      // /api/v1/bases/:baseId/tables/:table/...
      if (segments[2] === 'tables' && segments.length >= 4) {
        const tableSlug = segments[3];

        // POST /api/v1/bases/:baseId/tables/:table/upsert
        if (method === 'POST' && segments.length === 5 && segments[4] === 'upsert') {
          assertPermission(principal, 'create', { baseId, table: tableSlug });
          assertPermission(principal, 'update', { baseId, table: tableSlug });
          const body = await readAuthorizedBody();
          const matchFields = Array.isArray(body.matchFields)
            ? body.matchFields.map(String)
            : [];
          const { data } = extractRecordData(body);
          const res = airtable.upsertRecord(baseId, tableSlug, matchFields, data);
          return apiJson(res, res.action === 'created' ? 201 : 200);
        }

        // GET /api/v1/bases/:baseId/tables/:table/export
        if (method === 'GET' && segments.length === 5 && segments[4] === 'export') {
          const viewId = url.searchParams.get('viewId')?.trim() || undefined;
          const { expandLinks } = parsePagination(url);
          if (viewId) {
            const view = airtable.getView(viewId);
            if (!view) {
              return apiJson({ ok: false, error: 'NotFound', message: `La vista "${viewId}" no existe.` }, 404);
            }
            if (view.baseId !== baseId || view.tableSlug !== tableSlug) {
              return apiJson(
                {
                  ok: false,
                  error: 'BadRequest',
                  message: `La vista "${viewId}" pertenece a "${view.baseId}.${view.tableSlug}" y no a "${baseId}.${tableSlug}".`,
                },
                400,
              );
            }
            assertPermission(principal, 'read', {
              baseId: view.baseId,
              table: view.tableSlug,
            });
            assertRestExpandLinks(airtable, principal, view.baseId, view.tableSlug, expandLinks);
          }
          assertPermission(principal, 'read', { baseId, table: tableSlug });
          const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'json';
          assertRestExpandLinks(airtable, principal, baseId, tableSlug, expandLinks);
          const exported = airtable.exportTable(baseId, tableSlug, format, {
            viewId,
            expandLinks,
          });
          if (format === 'csv') {
            return new Response(exported.content, {
              status: 200,
              headers: {
                'content-type': 'text/csv; charset=utf-8',
                'content-disposition': `attachment; filename="${baseId}-${tableSlug}.csv"`,
                ...DEFAULT_API_HEADERS,
              },
            });
          }
          return apiJson({
            format: exported.format,
            rowCount: exported.rowCount,
            truncated: exported.truncated,
            rows: JSON.parse(exported.content),
          });
        }

        // /api/v1/bases/:baseId/tables/:table/records
        if (segments.length === 5 && segments[4] === 'records') {
          if (method === 'GET') {
            assertPermission(principal, 'read', { baseId, table: tableSlug });
            const { limit, offset, expandLinks, visibleFields } = parsePagination(url);
            assertRestExpandLinks(airtable, principal, baseId, tableSlug, expandLinks);
            const filters = parseApiFilters(url);
            const sorts = parseApiSorts(url);
            return apiJson(
              airtable.readRecords(baseId, tableSlug, {
                filters,
                sorts,
                visibleFields,
                limit,
                offset,
                expandLinks,
              }),
            );
          }

          if (method === 'POST') {
            assertPermission(principal, 'create', { baseId, table: tableSlug });
            const body = await readAuthorizedBody();
            const { data, expandLinks } = extractRecordData(body);
            assertRestExpandLinks(airtable, principal, baseId, tableSlug, expandLinks);
            const res = airtable.createRecord(baseId, tableSlug, data, { expandLinks });
            return apiJson({ row: res.row, eventId: res.event.eventId }, 201);
          }
        }

        // /api/v1/bases/:baseId/tables/:table/records/:id
        if (segments.length === 6 && segments[4] === 'records') {
          const rowId = parseRecordIdParam(segments[5]);
          if (method === 'GET') {
            assertPermission(principal, 'read', { baseId, table: tableSlug });
            const { expandLinks } = parsePagination(url);
            assertRestExpandLinks(airtable, principal, baseId, tableSlug, expandLinks);
            const row = airtable.getRecord(baseId, tableSlug, rowId, { expandLinks });
            if (!row) {
              return apiJson({ ok: false, error: 'NotFound', message: `Registro "${rowId}" no encontrado.` }, 404);
            }
            return apiJson({ row });
          }

          if (method === 'PATCH' || method === 'PUT') {
            assertPermission(principal, 'update', { baseId, table: tableSlug });
            const body = await readAuthorizedBody();
            const { data, expandLinks } = extractRecordData(body);
            assertRestExpandLinks(airtable, principal, baseId, tableSlug, expandLinks);
            const res = airtable.updateRecord(baseId, tableSlug, rowId, data, { expandLinks });
            return apiJson({ row: res.row, eventId: res.event.eventId });
          }

          if (method === 'DELETE') {
            assertPermission(principal, 'delete', { baseId, table: tableSlug });
            const res = airtable.deleteRecord(baseId, tableSlug, rowId);
            if (!res.deleted) {
              return apiJson({ ok: false, error: 'NotFound', message: `Registro "${rowId}" no encontrado.` }, 404);
            }
            return apiJson(res);
          }
        }

        // /api/v1/bases/:baseId/tables/:table/records/:id/comments
        if (
          segments.length === 7 &&
          segments[4] === 'records' &&
          segments[6] === 'comments'
        ) {
          const rowId = parseRecordIdParam(segments[5]);
          if (method === 'GET') {
            assertPermission(principal, 'read', { baseId, table: tableSlug });
            return apiJson({ comments: airtable.listComments(baseId, tableSlug, rowId) });
          }
          if (method === 'POST') {
            assertPermission(principal, 'create', { baseId, table: tableSlug });
            const body = await readAuthorizedBody();
            const text = typeof body.body === 'string' ? body.body.trim() : '';
            if (!text) {
              return apiJson({ ok: false, error: 'BadRequest', message: 'El campo "body" es requerido.' }, 400);
            }
            const author =
              typeof body.author === 'string' && body.author.trim()
                ? body.author.trim()
                : principal.name;
            const comment = airtable.addComment(baseId, tableSlug, rowId, author, text);
            return apiJson({ comment }, 201);
          }
        }
      }
    }

    // =========================================================================
    // Tablas SQLite crudas: /api/v1/tables/...
    // =========================================================================

    if (method === 'GET' && segments.length === 1 && segments[0] === 'tables') {
      const tables = store
        .listTables()
        .filter((t) => canReadPhysicalTable(principal, t.name));
      return apiJson({ tables });
    }

    if (segments[0] === 'tables' && segments.length >= 2) {
      const table = segments[1];

      // GET /api/v1/tables/:table
      if (method === 'GET' && segments.length === 2) {
        assertPermission(principal, 'read', { physicalTable: table });
        return apiJson({ table: store.describeTable(table) });
      }

      // /api/v1/tables/:table/records
      if (segments.length === 3 && segments[2] === 'records') {
        if (method === 'GET') {
          assertPermission(principal, 'read', { physicalTable: table });
          const { limit, offset, visibleFields } = parsePagination(url);
          const filters = parseApiFilters(url);
          const orderBy = parseApiSorts(url);
          return apiJson(
            store.readRecords(table, {
              filters,
              columns: visibleFields,
              orderBy,
              limit,
              offset,
            }),
          );
        }

        if (method === 'POST') {
          assertPermission(principal, 'create', { physicalTable: table });
          const body = await readAuthorizedBody();
          const { data } = extractRecordData(body);
          const res = store.createRecord(table, data);
          return apiJson({ row:res.row,eventId:res.event.eventId,seq:hasUnrestrictedTableScope(principal,['read','events'])?res.event.seq:undefined,cursor:store.encodeEventCursor(res.event.seq,{principal,table}) },201);
        }
      }

      // /api/v1/tables/:table/records/:id
      if (segments.length === 4 && segments[2] === 'records') {
        const id = parseRecordIdParam(segments[3]);
        if (method === 'GET') {
          assertPermission(principal, 'read', { physicalTable: table });
          const row = store.getRecord(table, id);
          if (!row) {
            return apiJson({ ok: false, error: 'NotFound', message: `Registro "${id}" no encontrado.` }, 404);
          }
          return apiJson({ row });
        }

        if (method === 'PATCH' || method === 'PUT') {
          assertPermission(principal, 'update', { physicalTable: table });
          const body = await readAuthorizedBody();
          const { data } = extractRecordData(body);
          const res = store.updateRecords(table, { id, data });
          if (res.updatedCount === 0) {
            return apiJson({ ok: false, error: 'NotFound', message: `Registro "${id}" no encontrado.` }, 404);
          }
          return apiJson({
            updatedCount: res.updatedCount,
            row: res.rows[0] ?? null,
            eventIds: res.events.map((e) => e.eventId),
          });
        }

        if (method === 'DELETE') {
          assertPermission(principal, 'delete', { physicalTable: table });
          const res = store.deleteRecords(table, { id });
          if (res.deletedCount === 0) {
            return apiJson({ ok: false, error: 'NotFound', message: `Registro "${id}" no encontrado.` }, 404);
          }
          return apiJson({
            deletedCount: res.deletedCount,
            deletedRows: res.deletedRows,
            eventIds: res.events.map((e) => e.eventId),
          });
        }
      }
    }

    return apiJson(
      {
        ok: false,
        error: 'NotFound',
        message: `Endpoint REST no encontrado: ${method} ${url.pathname}`,
        spec: '/api/v1/openapi.json',
      },
      404,
    );
  } catch (err) {
    return mapErrorToResponse(err);
  }
}
