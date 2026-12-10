import { request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectWorkerName,
  parseDevVars,
  readLocalDevVarsStatus,
  redactSecrets,
  serializeDevVars,
  SetupPayloadSchema,
  writeLocalDevVars,
  type CommandRunner,
  type CommandSpec,
} from '../src/setup/cloudflareOps.js';
import { parseSetupCliArgs } from '../src/setup/cli.js';
import { startSetupServer } from '../src/setup/setupServer.js';

function rawSetupHttp(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-cf-setup-'));
  await writeFile(
    join(dir, 'cloudflare.config.ts'),
    `export default { worker: { name: 'mcp-sqlite-airtable' } };\n`,
    'utf8',
  );
  const wranglerBin = join(dir, 'node_modules', 'wrangler', 'bin');
  await mkdir(wranglerBin, { recursive: true });
  await writeFile(join(wranglerBin, 'wrangler.js'), '// stub\n', 'utf8');
  await writeFile(join(wranglerBin, 'cf-wrangler.js'), '// stub\n', 'utf8');
  return dir;
}

describe('Interfaz local de configuración MCP_API_TOKEN (src/setup)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('gestiona .dev.vars preservando otras claves, enmascara hints, redacta secretos y valida flags CLI', async () => {
    const dir = await createTempWorkspace();
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    expect(detectWorkerName(dir)).toBe('mcp-sqlite-airtable');

    await writeFile(
      join(dir, '.dev.vars'),
      'CUSTOM_OTHER="keep-me"\nALLOW_UNAUTHENTICATED_DEV=true\n',
      'utf8',
    );

    const parsed = parseDevVars('CUSTOM_OTHER="keep-me"\nFOO=bar\n');
    expect(parsed).toEqual({ CUSTOM_OTHER: 'keep-me', FOO: 'bar' });
    expect(serializeDevVars({ A: 'hello world' })).toContain('A="hello world"');

    const secret = 'tok_super_secreto_1234567890_abcdef';
    await writeLocalDevVars(dir, {
      token: secret,
      workerName: 'mcp-sqlite-airtable',
      allowedOrigins: 'https://app.example.com',
      allowedHostnames: 'mcp.example.com',
      allowPrivateWebhooks: true,
      alsoSaveLocal: true,
    });

    const rawFile = await readFile(join(dir, '.dev.vars'), 'utf8');
    expect(rawFile).toContain('CUSTOM_OTHER=keep-me');
    expect(rawFile).toContain(`MCP_API_TOKEN=${secret}`);
    expect(rawFile).toContain('ALLOWED_ORIGINS=https://app.example.com');
    expect(rawFile).toContain('ALLOW_PRIVATE_WEBHOOKS=true');

    const status = await readLocalDevVarsStatus(dir);
    expect(status.exists).toBe(true);
    expect(status.hasToken).toBe(true);
    expect(status.tokenLength).toBe(secret.length);
    expect(status.tokenHint).toBe('tok_…cdef (35 chars)');
    expect(JSON.stringify(status)).not.toContain(secret);

    expect(redactSecrets(`Error con ${secret} en salida`, [secret])).toBe(
      'Error con [REDACTED] en salida',
    );

    expect(() =>
      SetupPayloadSchema.parse({ token: 'corto', workerName: 'mcp-sqlite-airtable' }),
    ).toThrow(/16/);
    expect(() =>
      SetupPayloadSchema.parse({
        token: 'abcdef1234567890\nEVIL=1',
        workerName: 'mcp-sqlite-airtable',
      }),
    ).toThrow(/saltos de línea/i);

    expect(parseSetupCliArgs(['--port', '4567', '--no-open'])).toEqual({
      port: 4567,
      openBrowser: false,
    });
    expect(() => parseSetupCliArgs(['--unknown'])).toThrow(/Flag desconocida/i);
  });

  it('protege rutas locales con Host/Origin/CSRF, límites de tamaño y flujo save-local/push-secret/deploy sin filtrar tokens', async () => {
    const dir = await createTempWorkspace();
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const secret = 'prod_token_9876543210_zyxwvut_strong';
    const recordedSpecs: CommandSpec[] = [];
    const boundSecrets=new Map<string,string>([['MCP_API_TOKEN','old-dummy'],['ALLOWED_ORIGINS','https://old.invalid'],['ALLOWED_HOSTNAMES','old.invalid'],['CUSTOM_OTHER','keep']]);
    let observedSecretsFilePath: string | null = null;
    let observedSecretsFileContent: string | null = null;
    let deployShouldFail = false;

    const accountA = '0123456789abcdef0123456789abcdef';
    const accountB = 'fedcba9876543210fedcba9876543210';
    const fakeRunner: CommandRunner = {
      async run(spec) {
        recordedSpecs.push(spec);
        if (spec.executable === 'cf' && spec.args[0] === 'auth') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              authenticated: true,
              email: 'dev@example.com',
              accounts: [
                { id: accountA, name: 'Cuenta Principal' },
                { id: accountB, name: 'Cuenta Secundaria' },
              ],
            }),
            stderr: '',
          };
        }
        if (spec.executable === 'cf' && spec.args[0] === 'workers' && spec.args[1] === 'secrets') {
          return { exitCode: 0, stdout: 'MCP_API_TOKEN  secret_text\n', stderr: '' };
        }
        if(spec.executable==='node'&&spec.args[1]==='secret'&&spec.args[2]==='list')return {exitCode:0,stdout:JSON.stringify([...boundSecrets.keys()].map(name=>({name,type:'secret_text'}))),stderr:''};
        if(spec.executable==='node'&&spec.args[1]==='secret'&&spec.args[2]==='delete'){boundSecrets.delete(spec.args[3]);return {exitCode:0,stdout:'Deleted',stderr:''};}
        if (spec.executable === 'node' && spec.args[1] === 'secret' && spec.args[2] === 'put') {
          boundSecrets.set(spec.args[3],spec.stdin??'');
          // Simula CLI imprimiendo accidentalmente el token para validar redacción
          return {
            exitCode: 0,
            stdout: `Uploaded ${spec.args[3]} with echo ${spec.stdin ?? ''}`,
            stderr: '',
          };
        }
        if (spec.executable === 'node' && spec.args[1] === 'build') {
          const folder=join(spec.cwd,'.cloudflare','output','v1','workers','default');await mkdir(folder,{recursive:true});
          await writeFile(join(folder,'worker.config.json'),JSON.stringify({name:spec.env?.AGENTBASE_SETUP_WORKER_NAME,env:{AIRTABLE_MCP:{worker:spec.env?.AGENTBASE_SETUP_WORKER_NAME}}}));
          return { exitCode: 0, stdout: 'Built Worker cleanly\n', stderr: '' };
        }
        if (spec.executable === 'cf' && spec.args[0] === 'deploy') {
          const idx = spec.args.indexOf('--secrets-file');
          const relPath = idx >= 0 ? spec.args[idx + 1] : undefined;
          if (relPath) {
            observedSecretsFilePath = join(spec.cwd, relPath);
            observedSecretsFileContent = await readFile(observedSecretsFilePath, 'utf8');
          }
          if (deployShouldFail) {
            return { exitCode: 1, stdout: '', stderr: `Deploy error near ${secret}` };
          }
          return { exitCode: 0, stdout: `Deployed https://${spec.env?.AGENTBASE_SETUP_WORKER_NAME}.workers.dev\n`, stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    };

    let shutdownCalled = false;
    const handle = await startSetupServer({
      projectRoot: dir,
      port: 0,
      runner: fakeRunner,
      onShutdown: () => {
        shutdownCalled = true;
      },
    });
    cleanups.push(() => handle.close());

    // 1. GET / devuelve UI HTML con CSP estricta
    const htmlRes = await rawSetupHttp({
      port: handle.port,
      path: '/',
      headers: { Host: `127.0.0.1:${handle.port}` },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(htmlRes.body).toContain('AgentBase · Configurar Token MCP en Cloudflare');
    const patternMatch = /id="workerNameInput"[^>]*pattern="([^"]+)"/.exec(htmlRes.body);
    expect(patternMatch?.[1]).toBe('[a-z0-9][a-z0-9\\-]{0,62}');
    expect(() => new RegExp(patternMatch![1], 'v')).not.toThrow();

    // 2. Host inválido -> 403
    const badHost = await rawSetupHttp({
      port: handle.port,
      path: '/',
      headers: { Host: 'evil.attacker.com:3456' },
    });
    expect(badHost.status).toBe(403);

    // 3. POST sin Origin permitido -> 403
    const badOrigin = await rawSetupHttp({
      port: handle.port,
      path: '/api/save-local',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: 'https://evil.example.com',
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(badOrigin.status).toBe(403);

    // 4. POST sin CSRF válido -> 403
    const badCsrf = await rawSetupHttp({
      port: handle.port,
      path: '/api/save-local',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': 'invalid-csrf',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(badCsrf.status).toBe(403);

    // 5. POST > 32 KB -> 413
    const bigBody = JSON.stringify({ token: 'x'.repeat(40_000) });
    const tooLarge = await rawSetupHttp({
      port: handle.port,
      path: '/api/save-local',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: bigBody,
    });
    expect(tooLarge.status).toBe(413);

    // 6. POST /api/save-local + GET /api/status (nunca expone el secreto completo)
    const saveRes = await rawSetupHttp({
      port: handle.port,
      path: '/api/save-local',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: secret,
        workerName: 'mcp-sqlite-airtable',
        allowedOrigins: 'https://claude.ai',
      }),
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.body).not.toContain(secret);

    const statusRes = await rawSetupHttp({
      port: handle.port,
      path: `/api/status?worker=mcp-sqlite-airtable&accountId=${accountA}`,
      headers: { Host: `127.0.0.1:${handle.port}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = JSON.parse(statusRes.body) as {
      authenticated: boolean;
      identity: string;
      accounts: Array<{ id: string; name: string }>;
      selectedAccountId: string | null;
      boundSecrets: string[];
      local: { hasToken: boolean; tokenHint: string };
    };
    expect(statusJson.authenticated).toBe(true);
    expect(statusJson.identity).toBe('dev@example.com');
    expect(statusJson.accounts).toHaveLength(2);
    expect(statusJson.selectedAccountId).toBe(accountA);
    expect(statusJson.boundSecrets).toContain('MCP_API_TOKEN');
    expect(statusJson.local.hasToken).toBe(true);
    expect(statusRes.body).not.toContain(secret);

    // 7. POST /api/push-secret: usa stdin (nunca args), propaga CLOUDFLARE_ACCOUNT_ID y redacta secreto
    const pushRes = await rawSetupHttp({
      port: handle.port,
      path: '/api/push-secret',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: secret,
        workerName: 'synthetic-custom-worker',
        accountId: accountA,
      }),
    });
    expect(pushRes.status).toBe(200);
    expect(pushRes.body).not.toContain(secret);
    expect(pushRes.body).toContain('[REDACTED]');
    const putCmd = recordedSpecs.find((s) => s.args[1] === 'secret' && s.args[2] === 'put');
    expect(putCmd?.stdin).toBe(secret);
    expect(putCmd?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(accountA);
    expect(putCmd?.args.join(' ')).not.toContain(secret);
    expect(boundSecrets.has('ALLOWED_ORIGINS')).toBe(false);expect(boundSecrets.has('ALLOWED_HOSTNAMES')).toBe(false);
    expect(boundSecrets.get('ALLOW_PRIVATE_WEBHOOKS')).toBe('false');expect(boundSecrets.get('CUSTOM_OTHER')).toBe('keep');

    // 8. POST /api/deploy: crea archivo temporal para cf deploy, propaga CLOUDFLARE_ACCOUNT_ID y elimina archivo al acabar
    const deployOkRes = await rawSetupHttp({
      port: handle.port,
      path: '/api/deploy',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: secret,
        workerName: 'synthetic-custom-worker',
        accountId: accountA,
      }),
    });
    expect(deployOkRes.status).toBe(200);
    expect(observedSecretsFilePath).toBeTruthy();
    expect(JSON.parse(observedSecretsFileContent!)).toEqual({ MCP_API_TOKEN: secret, ALLOW_PRIVATE_WEBHOOKS:'false' });
    expect(existsSync(observedSecretsFilePath!)).toBe(false);
    const deployCmd = recordedSpecs.find((s) => s.executable === 'cf' && s.args[0] === 'deploy');
    expect(deployCmd?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(accountA);
    expect(deployCmd?.env?.AGENTBASE_SETUP_WORKER_NAME).toBe('synthetic-custom-worker');
    expect(recordedSpecs.find(s=>s.args[1]==='build')?.env?.AGENTBASE_SETUP_WORKER_NAME).toBe('synthetic-custom-worker');

    deployShouldFail = true;
    const prevTmp = observedSecretsFilePath;
    const deployFailRes = await rawSetupHttp({
      port: handle.port,
      path: '/api/deploy',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        token: secret,
        workerName: 'synthetic-custom-worker',
      }),
    });
    expect(deployFailRes.status).toBe(500);
    expect(deployFailRes.body).not.toContain(secret);
    expect(deployFailRes.body).toContain('[REDACTED]');
    expect(observedSecretsFilePath).not.toBe(prevTmp);
    expect(existsSync(observedSecretsFilePath!)).toBe(false);

    // 9. POST /api/shutdown dispara cierre controlado
    const shutdownRes = await rawSetupHttp({
      port: handle.port,
      path: '/api/shutdown',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        Origin: handle.url,
        'X-Setup-Csrf': handle.csrfToken,
      },
    });
    expect(shutdownRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(shutdownCalled).toBe(true);
  });
});
