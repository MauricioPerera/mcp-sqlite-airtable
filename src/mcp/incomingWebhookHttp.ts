import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_WEBHOOK_BYTES, WebhookError, type WebhookManager } from '../events/webhookManager.js';

export async function handleIncomingWebhook(req: IncomingMessage, res: ServerResponse, id: string, manager: WebhookManager) {
  const send = (status: number, data: unknown) => { if (!res.writableEnded && !res.destroyed) { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status === 503 ? { 'retry-after': '60' } : {}) }); res.end(JSON.stringify(data)); } };
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); send(405, { error: 'Solo POST.' }); req.resume(); return; }
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) { send(415, { error: 'Usa application/json.' }); req.resume(); return; }
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') { send(415, { error: 'No se admite compresión del cuerpo firmado.' }); req.resume(); return; }
  if (Number(req.headers['content-length'] ?? 0) > MAX_WEBHOOK_BYTES) { send(413, { error: 'Evento demasiado grande.' }); req.resume(); return; }
  const timer = setTimeout(() => { send(408, { error: 'Tiempo de recepción agotado.' }); req.destroy(); }, 15_000);
  timer.unref();
  try {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of req) { bytes += chunk.length; if (bytes > MAX_WEBHOOK_BYTES) { send(413, { error: 'Evento demasiado grande.' }); req.destroy(); return; } chunks.push(Buffer.from(chunk)); }
    const result = await manager.receive(id, Buffer.concat(chunks), req.headers);
    send(200, result);
  } catch (error) {
    // SQL constraints and provider payloads can contain secrets or personal data.
    send(error instanceof WebhookError ? error.status : 422, { error: error instanceof WebhookError ? error.message : 'No se pudo guardar el evento; no fue confirmado. Revisa el esquema y reintenta.' });
  } finally { clearTimeout(timer); }
}
