import { getVaultClient, isVaultReference, parseVaultReference, type TrustedVaultReference } from '../vault/vaultClient.js';
import { getWebhookOutbox, EFFECTIVE_DELIVERY_STATE_SQL, type DeliveryState } from './webhookOutbox.js';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { AuthStore } from '../auth/authStore.js';
import { assertPermission, ROOT_ADMIN_PRINCIPAL, type AuthPrincipal } from '../auth/authTypes.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import type { EventHub } from './eventHub.js';
import { getTrash } from '../db/trashStore.js';
import { validateIdentifier } from '../db/sqlSafety.js';
import { deliverWebhook, isStandardWebhookSecret, validateWebhookUrl } from './webhookDispatcher.js';
import type { CrudOperation, FilterCondition } from '../types.js';

export type Provider = 'stripe' | 'standard' | 'hmac';
type Config = { payloadColumn?: string; mapping?: Record<string, string>; eventTypes?: string[]; subscriptionId?: string; url?: string };
type Hook = Record<string, unknown> & { id: string; direction: 'incoming' | 'outgoing'; provider: Provider; name: string; table_name: string; config_json: string; secret: string | null; enabled: number; owner_id: string; created_at: string; updated_at: string };
export class WebhookError extends Error { constructor(public status: number, message: string) { super(message); } }
export const INCOMING_PREFIX = '/webhooks/incoming/';
export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;
const secretEquals = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const fail = (status: number, message: string): never => { throw new WebhookError(status, message); };

// One manager per database. MCP request servers are intentionally short lived.
const managers = new WeakMap<SqliteStoreCore, WebhookManager>();
export function getWebhookManager(store: SqliteStoreCore, hub: EventHub, airtable?: AirtableEngine, auth?: AuthStore): WebhookManager {
  let manager = managers.get(store);
  if (!manager) { manager = new WebhookManager(store, hub, airtable, auth); managers.set(store, manager); }
  return manager;
}

export class WebhookManager {
  private readonly db;
  constructor(private readonly store: SqliteStoreCore, private readonly hub: EventHub, private readonly airtable?: AirtableEngine, private readonly auth?: AuthStore) {
    this.db = store.getDriver();
    this.db.exec(`CREATE TABLE IF NOT EXISTS _mcp_webhooks (
      id TEXT PRIMARY KEY, direction TEXT NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL,
      table_name TEXT NOT NULL, config_json TEXT NOT NULL, secret TEXT, enabled INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _mcp_webhook_receipts (
      endpoint_id TEXT NOT NULL, event_id TEXT NOT NULL, body_sha256 TEXT NOT NULL,
      event_type TEXT NOT NULL, received_at TEXT NOT NULL, status TEXT NOT NULL, row_id TEXT,
      PRIMARY KEY(endpoint_id,event_id));`);
    store.migrateLegacySubscriptionOwners();
    hub.setWebhookPresenter((sub,event)=>store.presentWebhookOccurrence(sub,event));
    hub.addWebhookGuard(sub => {
      if (!store.isSubscriptionAuthorized(sub)) return false;
      const row = this.db.get<Hook>('SELECT * FROM _mcp_webhooks WHERE id=? AND direction=?', sub.id, 'outgoing');
      if(isVaultReference(sub.webhookSecret)){
        if(!row||!sub.id.startsWith('hook_out_')||parseVaultReference(sub.webhookSecret!).actor!==row.owner_id||sub.ownerId!==row.owner_id)return false;
      }
      // Reserved managed ids cannot outlive their configuration or bypass a pause.
      return sub.id.startsWith('hook_out_') ? Boolean(row?.enabled && sub.table === row.table_name && sub.webhookSecret === row.secret && sub.webhookUrl === JSON.parse(row.config_json).url && this.ownerAllowed(row, 'events') && this.ownerAllowed(row, 'read')) : true;
    });
  }
  private requireAdmin(p: AuthPrincipal, table?: string) { assertPermission(p, 'admin', table ? { physicalTable: table } : undefined); }
  private hook(id: string): Hook { return this.db.get<Hook>('SELECT * FROM _mcp_webhooks WHERE id=?', id) ?? fail(404, 'Webhook inexistente o eliminado.'); }
  private ownerAllowed(hook: Hook, action: 'create' | 'read' | 'events'): boolean {
    const owner = hook.owner_id === 'root' ? ROOT_ADMIN_PRINCIPAL : this.auth?.getPrincipalById(hook.owner_id);
    if (!owner) return false;
    try { this.requireAdmin(owner, hook.table_name); assertPermission(owner, action, { physicalTable: hook.table_name }); return true; } catch { return false; }
  }
  private public(hook: Hook, origin?: string) {
    const { secret, config_json, ...row } = hook;
    return { ...row, enabled: Boolean(row.enabled), hasSecret: Boolean(secret), credentialMode: isVaultReference(secret) ? 'vault' : secret ? 'local' : 'pending', ...JSON.parse(config_json),
      ...(hook.direction === 'incoming' ? { path: INCOMING_PREFIX + hook.id, ...(origin ? { endpointUrl: new URL(INCOMING_PREFIX + hook.id, origin).href } : {}) } : {}),
      receipts: this.db.all('SELECT status, COUNT(*) count FROM _mcp_webhook_receipts WHERE endpoint_id=? GROUP BY status', hook.id) };
  }
  list(p: AuthPrincipal, origin?: string) { this.requireAdmin(p); return this.db.all<Hook>('SELECT * FROM _mcp_webhooks ORDER BY created_at DESC').filter(h => { try { this.requireAdmin(p, h.table_name); return true; } catch { return false; } }).map(h => this.public(h, origin)); }
  private insert(p: AuthPrincipal, id: string, direction: Hook['direction'], provider: Provider, name: string, table: string, config: Config, secret: string | null, enabled: boolean) {
    this.requireAdmin(p, table);
    if(isVaultReference(secret)&&parseVaultReference(secret!).actor!==p.id)throw new Error('La referencia no pertenece al actor autenticado.');
    const now = new Date().toISOString();
    this.db.run('INSERT INTO _mcp_webhooks VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, direction, provider, name, table, JSON.stringify(config), secret, enabled ? 1 : 0, p.id, now, now);
    return this.hook(id);
  }
  private checkSecret(provider: Provider, secret: string) {
    if (isVaultReference(secret)) throw new Error('Usa las herramientas de vault para vincular referencias seguras.');
    if (secret.length < 16 || secret.length > 512) throw new Error('El secreto debe tener entre 16 y 512 caracteres.');
    if (provider === 'stripe' && !secret.startsWith('whsec_')) throw new Error('Stripe requiere el secreto whsec_ del endpoint de Stripe.');
    if (provider === 'standard' && !isStandardWebhookSecret(secret)) throw new Error('Standard Webhooks requiere whsec_<base64> de 24 a 64 bytes.');
  }
  createIncoming(p: AuthPrincipal, input: { name: string; provider: Provider; table?: string; payloadColumn?: string; mapping?: Record<string, string>; eventTypes?: string[]; secret?: string; enabled?: boolean; trustedVaultReference?: TrustedVaultReference }, origin?: string) {
    if(!this.hub.supportsManagedWebhooks)throw new Error('Los receptores requieren el runtime Node.');
    this.requireAdmin(p);
    if (input.secret) this.checkSecret(input.provider, input.secret);
    const generated = input.provider !== 'stripe' && !input.secret && !input.trustedVaultReference;
    const secret = input.trustedVaultReference ?? input.secret ?? (generated ? (input.provider === 'standard' ? 'whsec_' + randomBytes(32).toString('base64') : randomBytes(32).toString('hex')) : null);
    const id = 'hook_in_' + randomUUID().replaceAll('-', '');
    return this.store.withTransaction(() => {
      let table = input.table;
      let mapping = input.mapping ?? {};
      const payloadColumn = input.payloadColumn ?? 'payload';
      if (!table) {
        if (!this.airtable) throw new Error('Especifica una tabla SQLite de destino.');
        this.requireAdmin(p, 'integrations__webhook_' + id.slice(-12));
        assertPermission(p, 'schema', { baseId: 'integrations' });
        if (!this.airtable.getBase('integrations')) this.airtable.createBase('integrations', 'Integraciones');
        const slug = 'webhook_' + id.slice(-12);
        const made = this.airtable.createTable({ baseId: 'integrations', slug, name: input.name, fields: [
          { name: 'event_id', type: 'text' }, { name: 'event_type', type: 'text' }, { name: 'provider', type: 'text' },
          { name: 'received_at', type: 'text' }, { name: 'payload', type: 'json' },
        ] });
        table = made.physicalTable;
        mapping = { event_id: '$event_id', event_type: '$event_type', provider: '$provider', received_at: '$received_at', ...mapping };
      }
      this.requireAdmin(p, table);
      assertPermission(p, 'create', { physicalTable: table });
      validateIdentifier(table);
      if (table.startsWith('_mcp_') || table === 'agentbase_alerts') throw new Error('No se pueden usar tablas internas como destino.');
      const columns = new Set(this.store.describeTable(table).columns.map(c => c.name));
      for (const column of [payloadColumn, ...Object.keys(mapping)]) { validateIdentifier(column); if (!columns.has(column)) throw new Error(`Columna inexistente: ${column}`); }
      if (payloadColumn in mapping || ['id', 'created_at', 'updated_at'].some(k => k in mapping)) throw new Error('No mapees la columna payload ni identificadores/campos administrados.');
      for (const pointer of Object.values(mapping)) if (!(pointer.startsWith('/') || ['$event_id', '$event_type', '$provider', '$received_at'].includes(pointer))) throw new Error('Los mapeos requieren JSON Pointer (/data/object/id) o $event_id, $event_type, $provider, $received_at.');
      const enabled = input.enabled ?? Boolean(secret);
      if (enabled && !secret) throw new Error('Configura el secreto de firma antes de activar el endpoint.');
      const hook = this.insert(p, id, 'incoming', input.provider, input.name, table, { payloadColumn, mapping, eventTypes: input.eventTypes }, secret, enabled);
      return { webhook: this.public(hook, origin), ...(generated ? { signingSecret: secret } : {}), setup: input.trustedVaultReference ? 'La credencial permanece en el vault externo; AgentBase guarda únicamente la referencia.' : input.provider === 'stripe' ? 'Registra endpointUrl en Stripe; configura después su secreto whsec_ mediante webhooks_configure y enabled:true. No requiere una API key de Stripe.' : 'El secreto generado se muestra solo en esta respuesta. Firma cada POST; no uses el token MCP.' };
    });
  }
  createOutgoing(p: AuthPrincipal, input: { name: string; table: string; url: string; secret?: string; operations?: CrudOperation[]; filters?: FilterCondition[]; enabled?: boolean; trustedVaultReference?: TrustedVaultReference }, origin?: string) {
    if(!this.hub.supportsManagedWebhooks)throw new Error('Los webhooks requieren el runtime Node.');
    this.requireAdmin(p, input.table);
    assertPermission(p, 'read', { physicalTable: input.table }); assertPermission(p, 'events', { physicalTable: input.table });
    this.store.describeTable(input.table); // No wildcard: makes feedback loops and scope mistakes explicit.
    const url = validateWebhookUrl(input.url, { allowPrivate: this.hub.allowPrivateWebhooks }).href;
    const secret = input.trustedVaultReference ?? input.secret ?? 'whsec_' + randomBytes(32).toString('base64');
    if (!input.trustedVaultReference) this.checkSecret('standard', secret);
    const id = 'hook_out_' + randomUUID().replaceAll('-', '');
    // A managed receiver cannot feed its own source table (which would recurse forever).
    const destination = /^\/webhooks\/incoming\/(hook_in_[a-f0-9]+)$/.exec(new URL(url).pathname)?.[1];
    if (destination) {
      const target = this.db.get<Hook>('SELECT * FROM _mcp_webhooks WHERE id=?', destination);
      const edges = new Map<string, string[]>();
      for (const h of this.db.all<Hook>('SELECT * FROM _mcp_webhooks WHERE direction=?', 'outgoing')) {
        const path = new URL(JSON.parse(h.config_json).url).pathname;
        const destId = /^\/webhooks\/incoming\/(hook_in_[a-f0-9]+)$/.exec(path)?.[1];
        const dest = destId ? this.db.get<Hook>('SELECT * FROM _mcp_webhooks WHERE id=?', destId) : undefined;
        if (dest) edges.set(h.table_name, [...(edges.get(h.table_name) ?? []), dest.table_name]);
      }
      const visited = new Set<string>();
      const reachesSource = (table: string): boolean => { if (table === input.table) return true; if (visited.has(table)) return false; visited.add(table); return (edges.get(table) ?? []).some(reachesSource); };
      if (target && reachesSource(target.table_name)) throw new Error('El receptor produciría un bucle de eventos entre tablas.');
    }
    return this.store.withTransaction(() => {
      const enabled = input.enabled ?? true;
      this.store.createSubscription({ id, ownerId:p.id, authorizationId:p.authorizationId, name: input.name, table: input.table, webhookUrl: url, webhookSecret: secret, operations: input.operations, filters: input.filters, ...(enabled ? {} : { ttlMs: -1 }) });
      const hook = this.insert(p, id, 'outgoing', 'standard', input.name, input.table, { subscriptionId: id, url }, secret, enabled);
      return { webhook: this.public(hook, origin), ...(!input.secret && !input.trustedVaultReference ? { signingSecret: secret } : {}) };
    });
  }
  configure(p: AuthPrincipal, id: string, change: { enabled?: boolean; secret?: string; eventTypes?: string[] }, origin?: string) {
    const hook = this.hook(id); this.requireAdmin(p, hook.table_name);
    if (hook.direction === 'outgoing' && change.eventTypes) throw new Error('eventTypes solo se aplica a receptores; los emisores usan operations y filters.');
    const secret = change.secret ?? hook.secret;
    if (change.secret) this.checkSecret(hook.provider, change.secret);
    const enabled = change.enabled ?? Boolean(hook.enabled);
    if (enabled && !secret) throw new Error('Primero configura el secreto de firma.');
    return this.store.withTransaction(() => {
      const config: Config = JSON.parse(hook.config_json);
      if (change.eventTypes) config.eventTypes = change.eventTypes;
      this.db.run('UPDATE _mcp_webhooks SET secret=?,enabled=?,config_json=?,updated_at=? WHERE id=?', secret, enabled ? 1 : 0, JSON.stringify(config), new Date().toISOString(), id);
      if (hook.direction === 'outgoing') {
        if (!this.store.getSubscription(id)) throw new Error('La suscripción fue eliminada. Restáurala desde la papelera antes de activar el webhook.');
        this.db.run('UPDATE _mcp_subscriptions SET webhook_secret=?,expires_at=?,updated_at=? WHERE id=?', secret, enabled ? null : '2000-01-01T00:00:00.000Z', new Date().toISOString(), id);
      }
      queueMicrotask(() => getWebhookOutbox(this.store)?.configurationChanged());
      return { webhook: this.public(this.hook(id), origin) };
    });
  }
  remove(p: AuthPrincipal, id: string) {
    const hook = this.hook(id); this.requireAdmin(p, hook.table_name);
    // Restoration is deliberately paused; receipts remain to prevent duplicate imports.
    return this.store.withTransaction(() => {
      this.configure(p, id, { enabled: false });
      getTrash(this.db).capture('webhook', `Webhook: ${hook.name}`, () => {
        this.db.run('DELETE FROM _mcp_subscriptions WHERE id=?', id);
        this.db.run('DELETE FROM _mcp_webhooks WHERE id=?', id);
      }, [id]);
      return { deleted: true, recoverable: true, id, restore: 'trash_restore; luego webhooks_configure enabled:true. Los datos recibidos y su deduplicación se conservan.' };
    });
  }
  receipts(p: AuthPrincipal, id: string, limit: number, offset: number) { const h = this.hook(id); this.requireAdmin(p, h.table_name); return this.db.all('SELECT event_id,event_type,received_at,status,row_id FROM _mcp_webhook_receipts WHERE endpoint_id=? ORDER BY received_at DESC LIMIT ? OFFSET ?', id, limit, offset); }
  async testOutgoing(p: AuthPrincipal, id: string) {
    const h = this.hook(id); this.requireAdmin(p, h.table_name);
    if (h.direction !== 'outgoing' || !h.enabled || !this.ownerAllowed(h, 'events')) throw new Error('El webhook saliente debe estar activo.');
    const sub = this.store.getSubscription(id); if (!sub) throw new Error('Falta la suscripción.');
    const eventId = 'test_' + randomUUID();
    const outbox = getWebhookOutbox(this.store);
    if (outbox) return { ...await outbox.sendNow(sub, { eventId, name: 'agentbase.webhook.test', timestamp: new Date().toISOString(), data: { table: h.table_name, operation: 'create', rowId: eventId, before: null, after: { test: true }, changedFields: [] }, cursor: '' }), eventId, synthetic: true };
    const delivered = await this.hub.enqueueWebhookTask(() => deliverWebhook(sub, { eventId, name: 'agentbase.webhook.test', timestamp: new Date().toISOString(), data: { table: h.table_name, operation: 'create', rowId: eventId, before: null, after: { test: true }, changedFields: [] }, cursor: '' }, { allowPrivate: this.hub.allowPrivateWebhooks }));
    return { delivered, eventId, synthetic: true };
  }
  deliveries(p: AuthPrincipal, subscriptionId?: string, state?: DeliveryState, limit = 25, offset = 0) {
    this.requireAdmin(p);
    const outbox = getWebhookOutbox(this.store); if (!outbox) throw new Error('La cola persistente requiere el servidor Node HTTP del VPS.');
    // Apply scope before pagination to avoid hiding eligible entries behind other tables.
    const rows = this.db.all<{ id: string; table_name: string }>(`SELECT id,table_name FROM _mcp_webhook_outbox WHERE (? IS NULL OR subscription_id=?) AND (? IS NULL OR ${EFFECTIVE_DELIVERY_STATE_SQL}=?) ORDER BY created_at DESC,id`, subscriptionId ?? null, subscriptionId ?? null, state ?? null, state ?? null);
    const visible = rows.filter(row => { try { this.requireAdmin(p, row.table_name); assertPermission(p, 'read', { physicalTable: row.table_name }); return true; } catch { return false; } });
    return { total: visible.length, deliveries: visible.slice(offset, offset + limit).map(row => outbox.publicJob(row.id)) };
  }
  delivery(p: AuthPrincipal, id: string, retry = false) {
    const outbox = getWebhookOutbox(this.store); if (!outbox) throw new Error('Cola persistente no disponible.');
    const job = outbox.publicJob(id); this.requireAdmin(p, job.table_name); assertPermission(p, 'read', { physicalTable: job.table_name });
    if (retry) { assertPermission(p, 'events', { physicalTable: job.table_name }); return { delivery: outbox.retry(id) }; }
    return { delivery: job, attempts: outbox.attempts(id), resolutions:outbox.resolutions(id) };
  }
  private verify(hook: Hook, raw: Buffer, headers: IncomingHttpHeaders): { id?: string } {
    if (!hook.secret) return fail(503, 'Endpoint pendiente de configurar.');
    const header = (name: string) => typeof headers[name] === 'string' ? headers[name] as string : '';
    let timestamp: string; let signatures: string[]; let expected: string; let id: string | undefined;
    if (hook.provider === 'stripe') {
      const parts = header('stripe-signature').split(',').map(x => x.trim().split('='));
      const times = parts.filter(([key]) => key === 't');
      if (times.length !== 1) return fail(401, 'Firma inválida.');
      timestamp = times[0][1]; signatures = parts.filter(([key]) => key === 'v1').map(x => x[1]);
      expected = createHmac('sha256', hook.secret).update(timestamp + '.').update(raw).digest('hex');
    } else if (hook.provider === 'standard') {
      timestamp = header('webhook-timestamp'); id = header('webhook-id');
      signatures = header('webhook-signature').split(' ').filter(s => s.startsWith('v1,')).map(s => s.slice(3));
      expected = createHmac('sha256', Buffer.from(hook.secret.slice(6), 'base64')).update(`${id}.${timestamp}.`).update(raw).digest('base64');
      if (!id || id.length > 256) return fail(401, 'Identificador de firma inválido.');
    } else {
      timestamp = header('x-webhook-timestamp'); id = header('x-webhook-id');
      signatures = [header('x-webhook-signature').replace(/^sha256=/, '')];
      expected = createHmac('sha256', hook.secret).update(`${id}.${timestamp}.`).update(raw).digest('hex');
      if (!id || id.length > 256) return fail(401, 'Identificador de firma inválido.');
    }
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !signatures.some(s => secretEquals(s, expected))) return fail(401, 'Firma inválida o vencida.');
    return { id };
  }
  async receive(id: string, raw: Buffer, headers: IncomingHttpHeaders) {
    const hook = this.hook(id);
    if (hook.direction !== 'incoming') return fail(404, 'Endpoint inexistente.');
    if (!hook.enabled) return fail(503, 'Webhook pausado. Reintenta cuando se active.');
    if (!this.ownerAllowed(hook, 'create')) return fail(403, 'El propietario ya no tiene permiso para recibir datos.');
    if (raw.length > MAX_WEBHOOK_BYTES) return fail(413, 'Evento demasiado grande.');
    let signed: {id?:string};
    if (isVaultReference(hook.secret)) {
      const credential = hook.secret!;
      try {
        const result = await getVaultClient().verify(credential, raw, Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,typeof v==='string'?v:undefined])));
        if (result.bodySha256 !== createHash('sha256').update(raw).digest('hex')) return fail(503,'Vault devolvió una verificación inconsistente.');
        if (this.hook(id).secret !== credential || !this.hook(id).enabled || !this.ownerAllowed(this.hook(id),'create')) return fail(503,'La configuración cambió durante la verificación.');
        signed = {id: result.messageId};
      } catch (error) { return fail(error && typeof error==='object' && 'status' in error && error.status===401 ? 401 : 503,'Vault no pudo verificar el evento.'); }
    } else signed = this.verify(hook, raw, headers);
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return fail(400, 'JSON inválido.'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(400, 'Se requiere un objeto JSON.');
    // Standard Webhooks callback verification is not a database event.
    if (hook.provider === 'standard' && typeof payload.challenge === 'string' && (Object.keys(payload).length === 1 || (Object.keys(payload).length === 2 && payload.type === 'verification'))) return { challenge: payload.challenge };
    const eventId = signed.id ?? payload.id;
    const eventType = payload.type ?? payload.name ?? 'webhook.received';
    if (typeof eventId !== 'string' || !eventId || eventId.length > 256 || typeof eventType !== 'string' || eventType.length > 256) return fail(400, 'Evento sin id/type válidos.');
    const sha = createHash('sha256').update(raw).digest('hex');
    const result = this.store.withTransaction(() => {
      const old = this.db.get<{ body_sha256: string; status: string; row_id: string }>('SELECT * FROM _mcp_webhook_receipts WHERE endpoint_id=? AND event_id=?', id, eventId);
      if (old) { if (old.body_sha256 !== sha) return fail(409, 'El id ya fue recibido con otro contenido.'); return { received: true, duplicate: true, status: old.status, rowId: old.row_id }; }
      const config: Config = JSON.parse(hook.config_json);
      const received = new Date().toISOString();
      const ignored = Boolean(config.eventTypes?.length && !config.eventTypes.includes(eventType));
      let rowId: string | null = null;
      if (!ignored) {
        const data: Record<string, unknown> = { [config.payloadColumn!]: payload };
        const special: Record<string, unknown> = { $event_id: eventId, $event_type: eventType, $provider: hook.provider, $received_at: received };
        for (const [column, pointer] of Object.entries(config.mapping ?? {})) {
          let value: unknown = special[pointer];
          if (pointer.startsWith('/')) { value = payload; for (const part of pointer.slice(1).split('/').map(s => s.replaceAll('~1', '/').replaceAll('~0', '~'))) { if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) { value = null; break; } value = (value as Record<string, unknown>)[part]; } }
          data[column] = value ?? null;
        }
        const logical = this.airtable ? this.db.get<{ base_id: string; slug: string }>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?', hook.table_name) : undefined;
        const result = logical ? this.airtable!.createRecord(logical.base_id, logical.slug, data) : this.store.createRecord(hook.table_name, data);
        rowId = result.event.rowId;
      }
      const status = ignored ? 'ignored' : 'stored';
      this.db.run('INSERT INTO _mcp_webhook_receipts VALUES(?,?,?,?,?,?,?)', id, eventId, sha, eventType, received, status, rowId);
      return { received: true, duplicate: false, status, rowId };
    });
    // Ignored events have a receipt but no row mutation; invalidate the receiving view after commit.
    if (!result.duplicate && result.status === 'ignored') this.hub.notifyResourceUpdated(`sqlite://tables/${hook.table_name}`);
    return result;
  }
}
