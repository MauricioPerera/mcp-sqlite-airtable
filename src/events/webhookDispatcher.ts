import { isVaultReference, deliverVaultWebhook } from '../vault/vaultClient.js';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { EventOccurrence, EventSubscription } from '../types.js';

export interface ValidateWebhookUrlOptions {
  allowPrivate?: boolean;
  allowHttp?: boolean;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true; // Multicast & reserved (224.0.0.0+)
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!addr.includes(':')) return null;

  // Handle trailing dotted IPv4 segment (e.g. ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  let trailingHextets: number[] = [];
  if (tail.includes('.')) {
    const m = IPV4_RE.exec(tail);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => o < 0 || o > 255)) return null;
    trailingHextets = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    addr = addr.slice(0, lastColon + 1).replace(/:$/, '') || '::';
    if (addr.endsWith(':') && !addr.endsWith('::')) addr += ':';
  }

  const dblParts = addr.split('::');
  if (dblParts.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (dblParts.length === 2) {
    const left = parseGroups(dblParts[0]);
    const right = parseGroups(dblParts[1]);
    if (!left || !right) return null;
    const totalPresent = left.length + right.length + trailingHextets.length;
    if (totalPresent > 8) return null;
    const zeros = new Array<number>(8 - totalPresent).fill(0);
    return [...left, ...zeros, ...right, ...trailingHextets];
  }

  const full = parseGroups(addr);
  if (!full) return null;
  const combined = [...full, ...trailingHextets];
  return combined.length === 8 ? combined : null;
}

function isPrivateOrReservedHostname(rawHost: string): boolean {
  const host = rawHost
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = IPV4_RE.exec(host);
  if (ipv4Match) {
    return isPrivateIpv4Octets(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) {
      return true;
    }
    const isAllZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    // :: (unspecified), ::1 (loopback), ::/96 (deprecated IPv4-compatible, e.g. ::127.0.0.1)
    if (isAllZeroPrefix && h[5] === 0) {
      if (h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
      return isPrivateIpv4Octets(
        (h[6] >> 8) & 0xff,
        h[6] & 0xff,
        (h[7] >> 8) & 0xff,
        h[7] & 0xff,
      );
    }
    // ::ffff:0:0/96 (IPv4-mapped)
    if (isAllZeroPrefix && h[5] === 0xffff) {
      return isPrivateIpv4Octets(
        (h[6] >> 8) & 0xff,
        h[6] & 0xff,
        (h[7] >> 8) & 0xff,
        h[7] & 0xff,
      );
    }
    // 64:ff9b::/96 (NAT64) and 64:ff9b:1::/48 (local-use NAT64)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      return true;
    }
    // 100::/64 (discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
      return true;
    }
    // 2002::/16 (6to4 embedding IPv4 in h[1..2])
    if (h[0] === 0x2002) {
      return isPrivateIpv4Octets(
        (h[1] >> 8) & 0xff,
        h[1] & 0xff,
        (h[2] >> 8) & 0xff,
        h[2] & 0xff,
      );
    }
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    if ((h[0] & 0xff00) === 0xff00) return true;
  }

  return false;
}

function isCloudflareWorkerRuntime(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.userAgent === 'string' &&
    navigator.userAgent.includes('Cloudflare-Workers')
  );
}

async function resolvePublicHostInNode(hostname: string): Promise<Array<{address:string;family:number}>> {
  if (isCloudflareWorkerRuntime()) {
    throw new Error('El transporte de webhooks con DNS fijado requiere el runtime Node.');
  }
  const cleanHost = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (IPV4_RE.test(cleanHost) || cleanHost.includes(':')) {
    return [{address:cleanHost,family:cleanHost.includes(':')?6:4}];
  }
  const dns = await import('node:dns/promises');
  const records = await dns.lookup(cleanHost, { all: true });
  if (records.length === 0) {
    throw new Error(`Webhook host "${cleanHost}" did not resolve to any IP address.`);
  }
  for (const record of records) {
    if (isPrivateOrReservedHostname(record.address)) {
      throw new Error(
        `Webhook host "${cleanHost}" resolved to restricted address "${record.address}".`,
      );
    }
  }
  return records;
}

/** One resolution, one validated address set, original hostname for TLS and Host. */
export async function requestWebhook(url:URL, body:string, headers:Record<string,string>, options?:WebhookDispatchOptions):Promise<Response> {
  const signal=AbortSignal.timeout(options?.timeoutMs??5000);
  if(options?.allowPrivate) return fetch(url,{method:'POST',headers,body,redirect:'manual',signal});
  const records=await Promise.race([resolvePublicHostInNode(url.hostname),new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
  signal.throwIfAborted();
  const https=await import('node:https');
  const {Readable}=await import('node:stream');
  const chosen=records[0];
  return new Promise<Response>((resolve,reject)=>{
    const req=https.request(url,{method:'POST',headers,agent:false,signal,lookup:(_hostname,opts,callback)=>{
      if(opts.all) callback(null,[chosen]);
      else callback(null,chosen.address,chosen.family);
    }},res=>{
      try{
        const responseHeaders=new Headers(),status=res.statusCode??502;
        for(const [name,value] of Object.entries(res.headers)) if(value!==undefined) responseHeaders.set(name,Array.isArray(value)?value.join(', '):String(value));
        const noBody=[204,205,304].includes(status);if(noBody)res.resume();
        resolve(new Response(noBody?null:Readable.toWeb(res) as ReadableStream<Uint8Array>,{status,headers:responseHeaders}));
      }catch(error){res.destroy();reject(error);}
    });
    req.once('error',reject);req.end(body);
  });
}

export function validateWebhookUrl(
  rawUrl: string,
  options?: ValidateWebhookUrlOptions,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid webhook URL: "${rawUrl}".`);
  }

  const allowPrivate = options?.allowPrivate === true;
  const allowHttp = options?.allowHttp === true || allowPrivate;

  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error(
      `Webhook URL protocol "${parsed.protocol}" is not allowed (HTTPS required).`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not embed credentials.');
  }

  if (!allowPrivate && isPrivateOrReservedHostname(parsed.hostname)) {
    throw new Error(
      `Webhook URL hostname "${parsed.hostname}" is restricted (loopback, private, or internal address).`,
    );
  }

  return parsed;
}

export class BoundedWebhookQueue {
  private activeCount = 0;
  private readonly pending: Array<() => void> = [];

  constructor(
    private readonly maxConcurrency = 4,
    private readonly maxPending = 1_000,
  ) {}

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.maxConcurrency && this.pending.length >= this.maxPending) {
      return Promise.reject(
        new Error(
          `Webhook queue saturated: maxPending (${this.maxPending}) reached.`,
        ),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.activeCount++;
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.activeCount--;
            const next = this.pending.shift();
            if (next) {
              next();
            }
          });
      };

      if (this.activeCount < this.maxConcurrency) {
        run();
      } else {
        this.pending.push(run);
      }
    });
  }
}

export function signWebhookPayload(
  secret: string,
  timestamp: string,
  body: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
}

export function isStandardWebhookSecret(secret?: string): boolean {
  if (!secret || !secret.startsWith('whsec_')) {
    return false;
  }
  const rawB64 = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
    return false;
  }
  const key = Buffer.from(rawB64, 'base64');
  if (key.length < 24 || key.length > 64) {
    return false;
  }
  const normalized = key.toString('base64').replace(/=+$/, '');
  return rawB64 === normalized || rawB64 === key.toString('base64');
}

export function signStandardWebhook(
  secret: string,
  messageId: string,
  timestampSec: number,
  body: string,
): string {
  const key = Buffer.from(secret.slice(6), 'base64');
  const mac = createHmac('sha256', key)
    .update(`${messageId}.${timestampSec}.${body}`, 'utf8')
    .digest('base64');
  return `v1,${mac}`;
}

export interface WebhookDispatchOptions {
  timeoutMs?: number;
  allowPrivate?: boolean;
  allowHttp?: boolean;
  onError?: (error: Error) => void;
  onResponse?: (status: number) => void;
}

export class WebhookHttpError extends Error {
  readonly retryable: boolean;
  constructor(public readonly status: number, public readonly retryAfterMs?: number) {
    super(status >= 300 && status < 400 ? `Webhook delivery rejected redirect status ${status}.` : `Webhook delivery failed with HTTP status ${status}`);
    this.name = 'WebhookHttpError';
    this.retryable = status >= 500 || [408, 425, 429].includes(status);
  }
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(86_400_000, Math.max(0, ms)) : undefined;
}

export async function dispatchSignedWebhook(
  url: string,
  body: string,
  headers: Record<string, string>,
  options?: WebhookDispatchOptions,
): Promise<void> {
  const validated = validateWebhookUrl(url, {
    allowPrivate: options?.allowPrivate,
    allowHttp: options?.allowHttp,
  });

  const response = await requestWebhook(validated,body,headers,options);

  try {
    options?.onResponse?.(response.status);
    if (response.status >= 300 && response.status < 400) {
      throw new WebhookHttpError(response.status);
    }
    if (!response.ok) {
      throw new WebhookHttpError(response.status, retryAfterMs(response.headers.get('retry-after')));
    }
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

export async function verifyStandardWebhookCallback(opts: {
  subscriptionId: string;
  url: string;
  secret: string;
  allowPrivate?: boolean;
  allowHttp?: boolean;
  timeoutMs?: number;
}): Promise<void> {
  if (!isStandardWebhookSecret(opts.secret)) {
    throw new Error('Secreto de webhook inválido: se requiere formato Standard Webhooks whsec_<base64>.');
  }
  const validated = validateWebhookUrl(opts.url, {
    allowPrivate: opts.allowPrivate,
    allowHttp: opts.allowHttp,
  });
  if (validated.hash) {
    throw new Error('Webhook URL must not include fragments.');
  }

  const challenge = randomUUID();
  const messageId = `verify_${randomUUID()}`;
  const timestampSec = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({ type: 'verification', challenge });
  const signature = signStandardWebhook(opts.secret, messageId, timestampSec, payload);

  const response = await requestWebhook(validated,payload,{
      'content-type': 'application/json',
      'webhook-id': messageId,
      'webhook-timestamp': String(timestampSec),
      'webhook-signature': signature,
      'x-mcp-subscription-id': opts.subscriptionId,
    }, {...opts,timeoutMs:opts.timeoutMs??10_000});

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `Webhook verification to ${validated.hostname} rejected redirect status ${response.status}.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Webhook verification failed with HTTP ${response.status}`);
  }

  let responseText = '';
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > 4096) {
            await reader.cancel().catch(() => {});
            throw new Error('Respuesta de verificación del callback demasiado grande.');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    responseText = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
    ).toString('utf8');
  }

  let parsedEcho: unknown;
  try {
    const parsed = JSON.parse(responseText) as { challenge?: unknown };
    parsedEcho = parsed?.challenge;
  } catch {
    parsedEcho = undefined;
  }

  const expectedBuf = Buffer.from(challenge, 'utf8');
  const receivedBuf = Buffer.from(typeof parsedEcho === 'string' ? parsedEcho : '', 'utf8');
  if (
    receivedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(receivedBuf, expectedBuf)
  ) {
    throw new Error('Falló la verificación del callback: challenge incorrecto.');
  }
}

export async function deliverWebhook(
  subscription: EventSubscription,
  occurrence: EventOccurrence,
  options?: WebhookDispatchOptions,
): Promise<boolean> {
  if (!subscription.webhookUrl) {
    return false;
  }

  if (isVaultReference(subscription.webhookSecret)) {
    try { return await deliverVaultWebhook(subscription, occurrence, options?.onResponse); } catch { options?.onError?.(new Error('Vault no pudo entregar el evento.')); return false; }
  }

  let body: string;
  let headers: Record<string, string>;

  if (subscription.webhookSecret && isStandardWebhookSecret(subscription.webhookSecret)) {
    const timestampSec = Math.floor(Date.now() / 1000);
    body = JSON.stringify({
      ...(occurrence.volatile?{volatile:true}:{}),
      eventId: occurrence.eventId,
      name: occurrence.name,
      timestamp: occurrence.timestamp,
      data: occurrence.data,
      cursor: occurrence.volatile?null:occurrence.cursor,
    });
    headers = {
      'content-type': 'application/json',
      'webhook-id': occurrence.eventId,
      'webhook-timestamp': String(timestampSec),
      'webhook-signature': signStandardWebhook(
        subscription.webhookSecret,
        occurrence.eventId,
        timestampSec,
        body,
      ),
      'x-mcp-subscription-id': subscription.id,
    };
  } else {
    body = JSON.stringify({
      subscriptionId: subscription.id,
      event: occurrence,
    });
    const timestamp = occurrence.timestamp;
    headers = {
      'content-type': 'application/json',
      'x-mcp-event-id': occurrence.eventId,
      'x-mcp-subscription-id': subscription.id,
      'x-mcp-timestamp': timestamp,
    };

    if (subscription.webhookSecret) {
      const signature = signWebhookPayload(
        subscription.webhookSecret,
        timestamp,
        body,
      );
      headers['x-mcp-signature'] = `sha256=${signature}`;
    }
  }

  try {
    await dispatchSignedWebhook(subscription.webhookUrl, body, headers, options);
    return true;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    options?.onError?.(error);
    return false;
  }
}
