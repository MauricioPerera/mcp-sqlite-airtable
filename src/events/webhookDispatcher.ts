import { createHmac } from 'node:crypto';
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

async function assertResolvedHostPublicInNode(hostname: string): Promise<void> {
  if (isCloudflareWorkerRuntime()) {
    return;
  }
  const cleanHost = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (IPV4_RE.test(cleanHost) || cleanHost.includes(':')) {
    return;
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

export interface WebhookDispatchOptions {
  timeoutMs?: number;
  allowPrivate?: boolean;
  allowHttp?: boolean;
  onError?: (error: Error) => void;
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

  if (!options?.allowPrivate) {
    await assertResolvedHostPublicInNode(validated.hostname);
  }

  const response = await fetch(validated.toString(), {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(options?.timeoutMs ?? 5000),
  });

  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error(
        `Webhook delivery to ${validated.hostname} rejected redirect status ${response.status}.`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `Webhook delivery to ${validated.hostname} failed with status ${response.status}`,
      );
    }
  } finally {
    await response.body?.cancel().catch(() => {});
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

  const body = JSON.stringify({
    subscriptionId: subscription.id,
    event: occurrence,
  });
  const timestamp = occurrence.timestamp;
  const headers: Record<string, string> = {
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

  try {
    await dispatchSignedWebhook(subscription.webhookUrl, body, headers, options);
    return true;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    options?.onError?.(error);
    return false;
  }
}
