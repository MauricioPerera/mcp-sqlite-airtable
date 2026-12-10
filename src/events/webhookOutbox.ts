import {decodeCursor} from '../types.js';
import type {AuthPrincipal} from '../auth/authTypes.js';
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteStoreCore } from '../db/sqliteStoreCore.js';
import type { EventHub } from './eventHub.js';
import type { DbEventRecord, EventOccurrence, EventSubscription } from '../types.js';
import { matchesEventSubscription, toEventOccurrence } from './filterEngine.js';
import { deliverWebhook, WebhookHttpError } from './webhookDispatcher.js';

export const EFFECTIVE_DELIVERY_STATE_SQL="CASE WHEN state='archived' THEN 'archived' WHEN legacy_wire_unknown=1 THEN 'blocked' ELSE state END";
export type DeliveryState = 'pending' | 'inflight' | 'retry' | 'delivered' | 'blocked' | 'failed' | 'archived';
type Job = Record<string, unknown> & { id: string; subscription_id: string; event_id: string; table_name: string; target_url: string; fingerprint: string; occurrence_json: string; wire_occurrence_json:string|null; legacy_wire_unknown:number; state: DeliveryState; attempts: number; cycle_attempts: number; due_at: number; lease_until: number | null; lease_token: string | null; last_status: number | null; last_error: string | null; created_at: string; updated_at: string; delivered_at: string | null };
export interface OutboxOptions {
  now?: () => number;
  random?: () => number;
  delaysMs?: number[];
  leaseMs?: number;
  concurrency?: number;
  deliver?: (sub: EventSubscription, occurrence: EventOccurrence) => Promise<boolean>;
  onError?: (error: Error) => void;
}
const instances = new WeakMap<SqliteStoreCore, WebhookOutbox>();
export function getWebhookOutbox(store: SqliteStoreCore): WebhookOutbox | undefined { return instances.get(store); }
export function startWebhookOutbox(store: SqliteStoreCore, hub: EventHub, options?: OutboxOptions): WebhookOutbox {
  let outbox = instances.get(store);
  if (!outbox) { outbox = new WebhookOutbox(store, hub, options); instances.set(store, outbox); }
  return outbox;
}
const fingerprint = (sub: EventSubscription) => createHash('sha256').update(JSON.stringify([sub.webhookUrl, sub.table, sub.operations, sub.filters, sub.changedFields ?? [], sub.matchTarget])).digest('hex');

export class WebhookOutbox {
  private readonly db;
  private readonly now;
  private readonly random;
  private readonly delays;
  private readonly leaseMs;
  private readonly concurrency;
  private readonly active = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private queued = false;
  private stopped = false;
  private readonly detach: Array<() => void>;
  constructor(private readonly store: SqliteStoreCore, private readonly hub: EventHub, private readonly options: OutboxOptions = {}) {
    this.db = store.getDriver(); this.now = options.now ?? Date.now; this.random = options.random ?? Math.random;
    this.delays = options.delaysMs ?? [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 86_400_000];
    this.leaseMs = options.leaseMs ?? 60_000; this.concurrency = options.concurrency ?? 4;
    this.db.exec(`CREATE TABLE IF NOT EXISTS _mcp_webhook_outbox (
      id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, event_seq INTEGER, table_name TEXT NOT NULL,
      target_url TEXT NOT NULL, fingerprint TEXT NOT NULL, occurrence_json TEXT NOT NULL, wire_occurrence_json TEXT,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, cycle_attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, last_status INTEGER, last_error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, delivered_at TEXT,
      UNIQUE(subscription_id,event_id));
      CREATE INDEX IF NOT EXISTS _mcp_webhook_outbox_due ON _mcp_webhook_outbox(state,due_at,lease_until);
      CREATE TABLE IF NOT EXISTS _mcp_webhook_attempts (
      id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, http_status INTEGER, error_code TEXT);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS _mcp_webhook_delivery_resolutions (
      id TEXT PRIMARY KEY,delivery_id TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN ('archive','restore')),
      actor TEXT NOT NULL,reason TEXT NOT NULL,evidence_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS _mcp_webhook_delivery_resolution_job ON _mcp_webhook_delivery_resolutions(delivery_id);`);
    const legacyWireSchema=!this.db.all<{name:string}>('PRAGMA table_info(_mcp_webhook_outbox)').some(column=>column.name==='wire_occurrence_json');
    this.db.transaction(()=>{
      if(legacyWireSchema)this.db.exec('ALTER TABLE _mcp_webhook_outbox ADD COLUMN wire_occurrence_json TEXT');
      if(!this.db.all<{name:string}>('PRAGMA table_info(_mcp_webhook_outbox)').some(column=>column.name==='legacy_wire_unknown'))this.db.exec('ALTER TABLE _mcp_webhook_outbox ADD COLUMN legacy_wire_unknown INTEGER NOT NULL DEFAULT 0');
      // An old attempt may have reached the receiver. Its exact wire bytes were never stored.
      if(legacyWireSchema)this.db.run("UPDATE _mcp_webhook_outbox SET legacy_wire_unknown=1 WHERE attempts>0 AND state!='delivered'");
    });
    // Additive migration: retain existing jobs and derive private ordering from their original cursor.
    if(!this.db.all<{name:string}>('PRAGMA table_info(_mcp_webhook_outbox)').some(column=>column.name==='event_seq'))this.db.exec('ALTER TABLE _mcp_webhook_outbox ADD COLUMN event_seq INTEGER');
    this.db.transaction(()=>{
      for(const row of this.db.all<{id:string;cursor:string}>(`SELECT id,json_extract(occurrence_json,'$.cursor') cursor FROM _mcp_webhook_outbox WHERE event_seq IS NULL AND COALESCE(json_extract(occurrence_json,'$.volatile'),0)!=1`))this.db.run('UPDATE _mcp_webhook_outbox SET event_seq=? WHERE id=?',decodeCursor(row.cursor),row.id);
    });
    this.db.exec('CREATE INDEX IF NOT EXISTS _mcp_webhook_outbox_resume ON _mcp_webhook_outbox(subscription_id,state,event_seq)');
    hub.addWebhookGuard(sub => store.isSubscriptionAuthorized(sub));
    this.detach = [store.addEventWriter(event => this.persistEvent(event)), store.addEventListener(() => this.wake()), hub.useDurableWebhooks(() => this.wake())];
    this.wake();
  }
  private insert(sub: EventSubscription, occurrence: EventOccurrence, table: string): string {
    const id = 'delivery_' + createHash('sha256').update(JSON.stringify([sub.id, occurrence.eventId])).digest('hex').slice(0, 40);
    const iso = new Date(this.now()).toISOString();
    this.db.run(`INSERT INTO _mcp_webhook_outbox (id,subscription_id,event_id,event_seq,table_name,target_url,fingerprint,occurrence_json,state,due_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?) ON CONFLICT(subscription_id,event_id) DO NOTHING`, id, sub.id, occurrence.eventId, occurrence.volatile?null:decodeCursor(occurrence.cursor), table, sub.webhookUrl!, fingerprint(sub), JSON.stringify(occurrence), this.now(), iso, iso);
    return id;
  }
  /** Enqueue retained history in the caller's subscription transaction. Unique job keys make retries idempotent. */
  replay(sub:EventSubscription,afterSeq:number,principal:AuthPrincipal):void {
    const scope={principal,subscriptionId:sub.id};
    let scanned=afterSeq,cursor=this.store.encodeEventCursor(scanned,scope);
    while(true){
      const page=this.store.pollEvents({...scope,cursor,ack:false,limit:200});
      for(const occurrence of page.occurrences)this.insert(sub,occurrence,occurrence.data.table);
      const next=this.store.decodeEventCursor(page.cursor,scope);
      if(!page.hasMore)return;
      if(next<=scanned)throw new Error('No se pudo continuar el histórico de eventos; no se creó la suscripción.');
      scanned=next;cursor=page.cursor;
    }
  }
  private persistEvent(event: DbEventRecord): void {
    const occurrence = toEventOccurrence(event);
    for (const sub of this.store.listSubscriptions()) if (sub.webhookUrl && this.hub.isWebhookAllowed(sub) && matchesEventSubscription(sub, event)) this.insert(sub, occurrence, event.table);
  }
  private job(id: string): Job | undefined { return this.db.get<Job>('SELECT * FROM _mcp_webhook_outbox WHERE id=?', id); }
  private eligible(job: Job): { sub?: EventSubscription; reason?: string } {
    if(job.state==='archived')return {reason:'delivery_archived'};
    if(job.legacy_wire_unknown)return {reason:'legacy_payload_unknown_reconciliation_required'};
    const sub = this.store.getSubscription(job.subscription_id);
    if (!sub?.webhookUrl) return { reason: 'subscription_missing' };
    if (sub.webhookUrl !== job.target_url || fingerprint(sub) !== job.fingerprint) return { reason: 'configuration_changed' };
    if (!this.hub.isWebhookAllowed(sub)) return { reason: 'paused_or_permission_denied' };
    if (sub.expiresAt && Date.parse(sub.expiresAt) <= this.now()) return { reason: 'subscription_expired' };
    return { sub };
  }
  wake(): void {
    if (this.stopped || this.queued) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.queued = true;
    queueMicrotask(() => { this.queued = false; if (this.stopped) return; try { this.pump(); } catch (error) { this.options.onError?.(new Error('No se pudo procesar la cola persistente de webhooks.')); this.arm(this.now() + 5_000); } });
  }
  /** Called on configuration/permission changes. Blocked data is retained, never discarded. */
  configurationChanged(): void {
    if (this.stopped) return;
    for (const job of this.db.all<Job>("SELECT * FROM _mcp_webhook_outbox WHERE state='blocked'")) if (this.eligible(job).sub) this.db.run("UPDATE _mcp_webhook_outbox SET state='retry',due_at=?,last_error=NULL WHERE id=? AND state='blocked'", this.now(), job.id);
    this.wake();
  }
  private arm(at: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; this.wake(); }, Math.min(2_147_483_647, Math.max(1, at - this.now())));
    this.timer.unref?.();
  }
  private pump(): void {
    while (!this.stopped && this.active.size < this.concurrency) {
      const job = this.db.get<Job>(`SELECT * FROM _mcp_webhook_outbox WHERE
        (state IN ('pending','retry') AND due_at<=?) OR (state='inflight' AND lease_until<=?)
        ORDER BY due_at,created_at LIMIT 1`, this.now(), this.now());
      if (!job) break;
      if (!this.begin(job)) break;
    }
    if (this.active.size < this.concurrency) {
      const next = this.db.get<{ at: number | null }>(`SELECT MIN(CASE WHEN state='inflight' THEN lease_until ELSE due_at END) at FROM _mcp_webhook_outbox WHERE state IN ('pending','retry','inflight')`);
      if (next?.at !== null && next?.at !== undefined) this.arm(next.at);
    }
  }
  private begin(job: Job): boolean {
    if (this.active.has(job.id)||job.state==='archived'||job.state==='delivered') return false;
    const { sub, reason } = this.eligible(job);
    if (!sub) { this.db.run("UPDATE _mcp_webhook_outbox SET state='blocked',last_error=?,lease_until=NULL,lease_token=NULL,updated_at=? WHERE id=?", reason!, new Date(this.now()).toISOString(), job.id); return true; }
    const token = randomUUID(); const iso = new Date(this.now()).toISOString();
    const claimed = this.db.transaction(() => {
      const changes = this.db.run(`UPDATE _mcp_webhook_outbox SET state='inflight',lease_token=?,lease_until=?,attempts=attempts+1,cycle_attempts=cycle_attempts+1,updated_at=?
        WHERE id=? AND ((state IN ('pending','retry') AND due_at<=?) OR (state='inflight' AND lease_until<=?))`, token, this.now() + this.leaseMs, iso, job.id, this.now(), this.now()).changes;
      if (changes) this.db.run('INSERT INTO _mcp_webhook_attempts(id,delivery_id,attempt,started_at) VALUES(?,?,?,?)', token, job.id, job.attempts + 1, iso);
      return changes;
    });
    if (!claimed) return false;
    const task = this.attempt(this.job(job.id)!, sub, token).catch(() => { this.options.onError?.(new Error('Falló la actualización de una entrega; se recuperará al vencer su lease.')); }).finally(() => { this.active.delete(job.id); this.wake(); });
    this.active.set(job.id, task);
    return true;
  }
  private wireOccurrence(job:Job,sub:EventSubscription,token:string):EventOccurrence {
    return this.db.transaction(()=>{
      const current=this.job(job.id);
      if(!current||current.state!=='inflight'||current.lease_token!==token)throw new Error('delivery_lease_changed');
      if(current.wire_occurrence_json)return JSON.parse(current.wire_occurrence_json) as EventOccurrence;
      const wire=JSON.stringify(this.store.presentWebhookOccurrence(sub,JSON.parse(current.occurrence_json) as EventOccurrence));
      if(!this.db.run("UPDATE _mcp_webhook_outbox SET wire_occurrence_json=? WHERE id=? AND lease_token=? AND state='inflight' AND wire_occurrence_json IS NULL",wire,job.id,token).changes)throw new Error('delivery_lease_changed');
      return JSON.parse(wire) as EventOccurrence;
    });
  }
  private async attempt(job: Job, sub: EventSubscription, token: string): Promise<void> {
    let error: Error | undefined;
    let httpStatus: number | undefined;
    let delivered = false;
    try {
      delivered = this.options.deliver ? await this.options.deliver(sub, this.wireOccurrence(job,sub,token)) : await this.hub.enqueueWebhookTask(() => {
        const current = this.eligible(job).sub;
        if (!current) throw new Error('configuration_changed_before_dispatch');
        return deliverWebhook(current, this.wireOccurrence(job,current,token), { allowPrivate: this.hub.allowPrivateWebhooks, onError: e => { error = e; }, onResponse: status => { httpStatus = status; } });
      });
    } catch (caught) { error = caught instanceof Error ? caught : new Error('transport_error'); }
    const http = error instanceof WebhookHttpError ? error : undefined;
    const permanent = Boolean(http && !http.retryable);
    const exhausted = job.cycle_attempts >= this.delays.length + 1;
    const state: DeliveryState = delivered ? 'delivered' : permanent || exhausted ? 'failed' : 'retry';
    const code = delivered ? null : http ? `http_${http.status}` : 'transport_or_policy_error';
    const base = this.delays[Math.min(job.cycle_attempts - 1, this.delays.length - 1)] ?? 5_000;
    const delay = Math.max(1, Math.round(base * (0.8 + this.random() * 0.4)), http?.retryAfterMs ?? 0);
    const finished = new Date(this.now()).toISOString();
    const changed = this.db.transaction(() => {
      this.db.run('UPDATE _mcp_webhook_attempts SET finished_at=?,http_status=?,error_code=? WHERE id=?', finished, httpStatus ?? http?.status ?? null, code, token);
      return this.db.run(`UPDATE _mcp_webhook_outbox SET state=?,due_at=?,lease_until=NULL,lease_token=NULL,last_status=?,last_error=?,updated_at=?,delivered_at=? WHERE id=? AND lease_token=? AND state='inflight'`, state, this.now() + delay, httpStatus ?? http?.status ?? null, code, finished, delivered ? finished : null, job.id, token).changes;
    });
    // Do not recursively generate alerts when delivery of an alert itself fails.
    if (changed && state === 'failed' && job.table_name !== 'agentbase_alerts') this.store.publishTrashAlert({ id: randomUUID(), code: exhausted ? 'webhook_delivery_exhausted' : 'webhook_delivery_rejected', severity: 'critical', operation: 'webhook_delivery', kind: 'webhook', objectId: job.id, rows: 1, bytes: Buffer.byteLength(job.occurrence_json), durationMs: 0, timestamp: finished });
  }
  async sendNow(sub: EventSubscription, occurrence: EventOccurrence): Promise<{ deliveryId: string; delivered: boolean; queued: boolean }> {
    const deliveryId = this.store.withTransaction(() => this.insert(sub, occurrence, occurrence.data.table));
    if (this.active.size < this.concurrency) this.begin(this.job(deliveryId)!);
    await this.active.get(deliveryId);
    this.wake(); const job = this.job(deliveryId)!;
    return { deliveryId, delivered: job.state === 'delivered', queued: ['pending', 'retry', 'inflight'].includes(job.state) };
  }
  publicJob(id: string) {
    const job = this.job(id); if (!job) throw new Error('Entrega inexistente.');
    const { occurrence_json, wire_occurrence_json, target_url, fingerprint: _, lease_token, event_seq, legacy_wire_unknown, ...safe } = job;
    const visible=job.legacy_wire_unknown&&job.state!=='archived'?{...safe,state:'blocked',last_error:'legacy_payload_unknown_reconciliation_required'}:safe;
    const resolution=this.db.get<{action:string;actor:string;reason:string;created_at:string}>('SELECT action,actor,reason,created_at FROM _mcp_webhook_delivery_resolutions WHERE delivery_id=? ORDER BY rowid DESC LIMIT 1',id);
    return resolution?{...visible,resolution}:visible;
  }
  list(subscriptionId?: string, state?: DeliveryState, limit = 25, offset = 0) {
    const rows = this.db.all<{ id: string }>(`SELECT id FROM _mcp_webhook_outbox WHERE (? IS NULL OR subscription_id=?) AND (? IS NULL OR ${EFFECTIVE_DELIVERY_STATE_SQL}=?) ORDER BY created_at DESC,id LIMIT ? OFFSET ?`, subscriptionId ?? null, subscriptionId ?? null, state ?? null, state ?? null, limit, offset);
    return rows.map(row => this.publicJob(row.id));
  }
  attempts(id: string) { return this.db.all('SELECT attempt,started_at,finished_at,http_status,error_code FROM _mcp_webhook_attempts WHERE delivery_id=? ORDER BY attempt', id); }
  resolutions(id:string){return this.db.all('SELECT action,actor,reason,created_at FROM _mcp_webhook_delivery_resolutions WHERE delivery_id=? ORDER BY rowid',id);}
  retry(id: string) {
    const job = this.job(id); if (!job) throw new Error('Entrega inexistente.');
    if(job.state==='archived')throw new Error('Entrega archivada: requiere restauración explícita a revisión antes de cualquier reintento.');
    if(job.legacy_wire_unknown)throw new Error('Entrega anterior sin payload enviado verificable: requiere reconciliar el cuerpo original con el receptor antes de reintentar.');
    if (['delivered', 'inflight'].includes(job.state)) throw new Error('No se puede repetir una entrega confirmada o en curso.');
    if (!this.eligible(job).sub) throw new Error('Primero restaura/activa la suscripción, sus permisos y su destino original.');
    this.db.run("UPDATE _mcp_webhook_outbox SET state='retry',cycle_attempts=0,due_at=?,last_error=NULL,updated_at=? WHERE id=?", this.now(), new Date(this.now()).toISOString(), id);
    this.wake(); return this.publicJob(id);
  }
  async close(): Promise<void> {
    this.stopped = true; if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([...this.active.values()]);
    for (const fn of this.detach) fn();
    instances.delete(this.store);
  }
}
