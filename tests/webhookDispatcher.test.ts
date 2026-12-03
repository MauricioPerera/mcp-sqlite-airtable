import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockDnsLookup } = vi.hoisted(() => ({
  mockDnsLookup: vi.fn(async (host: string) => {
    if (host === 'rebind.example.test') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

vi.mock('node:dns/promises', () => ({
  lookup: mockDnsLookup,
}));

import {
  BoundedWebhookQueue,
  deliverWebhook,
  signWebhookPayload,
  validateWebhookUrl,
} from '../src/events/webhookDispatcher.js';
import type { EventOccurrence, EventSubscription } from '../src/types.js';

describe('webhookDispatcher SSRF & entrega segura (EGM-B2)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  const sampleSub = (webhookUrl?: string, webhookSecret?: string): EventSubscription => ({
    id: 'sub_1',
    table: 'orders',
    operations: ['create'],
    filters: [],
    matchTarget: 'any',
    webhookUrl,
    webhookSecret,
    lastSeq: 0,
    resourceUri: 'sqlite://events/subscriptions/sub_1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const sampleOccurrence: EventOccurrence = {
    eventId: 'evt_1',
    name: 'sqlite.record.created',
    timestamp: '2026-12-01T00:00:00.000Z',
    data: {
      table: 'orders',
      operation: 'create',
      rowId: '1',
      before: null,
      after: { id: 1, total: 99 },
      changedFields: ['total'],
    },
    cursor: 'eyJzZXEiOjF9',
  };

  it('bloquea direcciones loopback, privadas, metadata cloud, file:// y HTTP plano por defecto', () => {
    expect(() => validateWebhookUrl('http://127.0.0.1:8080/hook')).toThrow(/HTTPS/i);
    expect(() => validateWebhookUrl('https://127.0.0.1/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://localhost/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://10.0.0.5/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://192.168.1.10/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://172.16.0.1/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[::1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[::ffff:127.0.0.1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[::127.0.0.1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[64:ff9b::127.0.0.1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[2002:7f00:1::1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://[100::1]/hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://localhost./hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('https://printer.local./hook')).toThrow(/restricted/i);
    expect(() => validateWebhookUrl('file:///etc/passwd')).toThrow(/HTTPS/i);
    expect(() => validateWebhookUrl('https://user:pass@hooks.example.com/hook')).toThrow(/credentials/i);

    const ok = validateWebhookUrl('https://hooks.example.com/events');
    expect(ok.hostname).toBe('hooks.example.com');
  });

  it('retorna false si no hay webhookUrl configurada', async () => {
    const delivered = await deliverWebhook(sampleSub(undefined), sampleOccurrence);
    expect(delivered).toBe(false);
  });

  it('entrega webhooks firmados HMAC-SHA256, sin firma, rechaza redirects 302 y reporta errores 500/timeout', async () => {
    let lastHeaders: Record<string, string | string[] | undefined> = {};
    let lastBody = '';
    let routeMode: 'ok' | 'redirect' | 'error' | 'slow' = 'ok';

    const srv = createServer((req, res) => {
      if (routeMode === 'slow') {
        setTimeout(() => {
          res.writeHead(200);
          res.end('late');
        }, 400);
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastHeaders = req.headers;
        lastBody = Buffer.concat(chunks).toString('utf8');
        if (routeMode === 'redirect') {
          res.writeHead(302, { Location: 'http://169.254.169.254/' });
          res.end();
          return;
        }
        if (routeMode === 'error') {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        res.writeHead(200);
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;
    const targetUrl = `http://127.0.0.1:${port}/hook`;

    // 1. Signed 200 OK
    const signedOk = await deliverWebhook(sampleSub(targetUrl, 'my-secret'), sampleOccurrence, {
      allowPrivate: true,
    });
    expect(signedOk).toBe(true);
    const expectedSig = signWebhookPayload('my-secret', sampleOccurrence.timestamp, lastBody);
    expect(lastHeaders['x-mcp-signature']).toBe(`sha256=${expectedSig}`);

    // 2. Unsigned 200 OK
    const unsignedOk = await deliverWebhook(sampleSub(targetUrl), sampleOccurrence, {
      allowPrivate: true,
    });
    expect(unsignedOk).toBe(true);
    expect(lastHeaders['x-mcp-signature']).toBeUndefined();

    // 3. Reject 302 redirect (prevent SSRF pivot)
    routeMode = 'redirect';
    const errors: Error[] = [];
    const redirected = await deliverWebhook(sampleSub(targetUrl), sampleOccurrence, {
      allowPrivate: true,
      onError: (e) => errors.push(e),
    });
    expect(redirected).toBe(false);
    expect(errors.at(-1)?.message).toMatch(/redirect status 302/i);

    // 4. Reject 500
    routeMode = 'error';
    const errored = await deliverWebhook(sampleSub(targetUrl), sampleOccurrence, {
      allowPrivate: true,
      onError: (e) => errors.push(e),
    });
    expect(errored).toBe(false);
    expect(errors.at(-1)?.message).toMatch(/status 500/i);

    // 5. Timeout abort
    routeMode = 'slow';
    const timedOut = await deliverWebhook(sampleSub(targetUrl), sampleOccurrence, {
      allowPrivate: true,
      timeoutMs: 60,
      onError: (e) => errors.push(e),
    });
    expect(timedOut).toBe(false);
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it('bloquea en Node un dominio cuyo DNS resuelve a IP privada/loopback (design-2-1)', async () => {
    const errors: Error[] = [];
    const ok = await deliverWebhook(
      sampleSub('https://rebind.example.test/hook'),
      sampleOccurrence,
      {
        onError: (e) => errors.push(e),
      },
    );
    expect(ok).toBe(false);
    expect(mockDnsLookup).toHaveBeenCalledWith('rebind.example.test', { all: true });
    expect(errors.at(-1)?.message).toMatch(/resolved to restricted address/i);
  });

  it('BoundedWebhookQueue rechaza nuevas tareas cuando excede maxPending', async () => {
    const queue = new BoundedWebhookQueue(1, 2);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = queue.enqueue(async () => {
      await gate;
      return 'one';
    });
    const p2 = queue.enqueue(async () => 'two');
    const p3 = queue.enqueue(async () => 'three');
    const p4 = queue.enqueue(async () => 'overflow');

    await expect(p4).rejects.toThrow(/maxPending \(2\) reached/i);
    releaseFirst();
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['one', 'two', 'three']);
  });
});
