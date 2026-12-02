import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ZodError } from 'zod';
import {
  buildAndDeployWithSecrets,
  checkCloudflareStatus,
  createDefaultCommandRunner,
  detectWorkerName,
  pushSecretsToWorker,
  SetupPayloadSchema,
  writeLocalDevVars,
  type CommandRunner,
  type SetupPayload,
} from './cloudflareOps.js';
import { renderSetupHtml } from './uiHtml.js';

const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_SETUP_PORT = 3456;

export interface StartSetupServerOptions {
  projectRoot?: string;
  port?: number;
  runner?: CommandRunner;
  onShutdown?: () => void;
}

export interface SetupServerHandle {
  server: Server;
  host: '127.0.0.1';
  port: number;
  url: string;
  csrfToken: string;
  close: () => Promise<void>;
}

function constantTimeTokenMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = createHash('sha256').update(actual, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('El cuerpo de la petición excede el límite de 32 KB.');
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Cuerpo JSON inválido.');
  }
}

export async function startSetupServer(
  options: StartSetupServerOptions = {},
): Promise<SetupServerHandle> {
  const host = '127.0.0.1' as const;
  const projectRoot = options.projectRoot ?? process.cwd();
  const requestedPort = options.port ?? DEFAULT_SETUP_PORT;
  const runner = options.runner ?? createDefaultCommandRunner();
  const csrfToken = randomBytes(24).toString('base64url');
  const defaultWorkerName = detectWorkerName(projectRoot);

  let actualPort = requestedPort;
  let busy = false;
  let closed = false;

  const isAllowedHostHeader = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return normalized === `127.0.0.1:${actualPort}` || normalized === `localhost:${actualPort}`;
  };

  const isAllowedOriginHeader = (originHeader: string | undefined): boolean => {
    if (!originHeader) return false;
    const normalized = originHeader.trim().toLowerCase();
    return (
      normalized === `http://127.0.0.1:${actualPort}` ||
      normalized === `http://localhost:${actualPort}`
    );
  };

  const parsePayload = async (req: IncomingMessage): Promise<SetupPayload> => {
    const raw = await readJsonBody(req);
    const base =
      typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    return SetupPayloadSchema.parse({
      workerName: defaultWorkerName,
      ...base,
    });
  };

  const server = createServer(async (req, res) => {
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isAllowedHostHeader(rawHost)) {
      sendJson(res, 403, {
        ok: false,
        error: 'Forbidden',
        message: 'Cabecera Host no permitida.',
      });
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? '/', `http://${rawHost}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request', message: 'URL inválida.' });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const html = renderSetupHtml({
        csrfToken,
        workerName: defaultWorkerName,
      });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
      const requestedWorker = reqUrl.searchParams.get('worker') ?? defaultWorkerName;
      const requestedAccountId = reqUrl.searchParams.get('accountId') ?? undefined;
      const status = await checkCloudflareStatus(
        projectRoot,
        requestedWorker,
        runner,
        requestedAccountId,
      );
      sendJson(res, 200, status);
      return;
    }

    if (req.method === 'POST') {
      const originHeader =
        typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isAllowedOriginHeader(originHeader)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Forbidden',
          message: 'Origin no permitido para acciones locales.',
        });
        return;
      }

      const csrfHeader =
        typeof req.headers['x-setup-csrf'] === 'string'
          ? req.headers['x-setup-csrf']
          : undefined;
      if (!constantTimeTokenMatch(csrfHeader, csrfToken)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Forbidden',
          message: 'Token CSRF inválido o ausente.',
        });
        return;
      }

      if (reqUrl.pathname === '/api/shutdown') {
        sendJson(res, 200, {
          ok: true,
          message: 'Cerrando interfaz local...',
          steps: [],
        });
        setTimeout(() => {
          void closeHandle().then(() => options.onShutdown?.());
        }, 40);
        return;
      }

      if (busy) {
        sendJson(res, 409, {
          ok: false,
          message: 'Ya hay una operación en curso. Espera a que finalice.',
          steps: [],
        });
        return;
      }

      if (
        reqUrl.pathname === '/api/save-local' ||
        reqUrl.pathname === '/api/push-secret' ||
        reqUrl.pathname === '/api/deploy'
      ) {
        busy = true;
        try {
          const payload = await parsePayload(req);
          if (reqUrl.pathname === '/api/save-local') {
            const local = await writeLocalDevVars(projectRoot, payload);
            sendJson(res, 200, {
              ok: true,
              message: `Variables guardadas en .dev.vars (${local.tokenHint ?? 'token actualizado'}).`,
              steps: [],
              savedLocal: true,
              local,
            });
            return;
          }

          if (reqUrl.pathname === '/api/push-secret') {
            const result = await pushSecretsToWorker(projectRoot, payload, runner);
            sendJson(res, result.ok ? 200 : 500, result);
            return;
          }

          const result = await buildAndDeployWithSecrets(projectRoot, payload, runner);
          sendJson(res, result.ok ? 200 : 500, result);
          return;
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { ok: false, message: err.message, steps: [] });
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { ok: false, message: err.message, steps: [] });
            return;
          }
          if (err instanceof ZodError) {
            sendJson(res, 400, {
              ok: false,
              message: err.issues.map((i) => i.message).join(' '),
              steps: [],
            });
            return;
          }
          sendJson(res, 500, {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            steps: [],
          });
          return;
        } finally {
          busy = false;
        }
      }
    }

    sendJson(res, 404, {
      ok: false,
      error: 'Not Found',
      message: 'Ruta no encontrada.',
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;

  const closeHandle = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    if (server.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    }
  };

  return {
    server,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    csrfToken,
    close: closeHandle,
  };
}
