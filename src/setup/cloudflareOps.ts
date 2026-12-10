import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const DEFAULT_WORKER_NAME = 'mcp-sqlite-airtable';
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const MAX_OUTPUT_BYTES = 64 * 1024;

export interface CloudflareAccount {
  id: string;
  name: string;
}

function noControlChars(label: string) {
  return (val: string) => {
    if (CONTROL_CHAR_RE.test(val)) {
      throw new Error(`${label} no puede contener saltos de línea ni bytes nulos.`);
    }
    return val;
  };
}

export const SetupPayloadSchema = z.object({
  token: z
    .string()
    .min(16, 'El token debe tener al menos 16 caracteres.')
    .max(512, 'El token no puede exceder 512 caracteres.')
    .refine((v) => !CONTROL_CHAR_RE.test(v), 'El token no puede contener saltos de línea ni bytes nulos.'),
  workerName: z
    .string()
    .trim()
    .regex(WORKER_NAME_RE, 'Nombre de Worker inválido (usa minúsculas, números y guiones).')
    .default(DEFAULT_WORKER_NAME),
  accountId: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
      .string()
      .trim()
      .regex(
        ACCOUNT_ID_RE,
        'ID de cuenta Cloudflare inválido (debe ser hexadecimal de 32 caracteres).',
      )
      .optional(),
  ),
  allowedOrigins: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => !CONTROL_CHAR_RE.test(v), 'ALLOWED_ORIGINS no puede contener saltos de línea.')
    .optional(),
  allowedHostnames: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => !CONTROL_CHAR_RE.test(v), 'ALLOWED_HOSTNAMES no puede contener saltos de línea.')
    .optional(),
  allowPrivateWebhooks: z.boolean().optional().default(false),
  alsoSaveLocal: z.boolean().optional().default(false),
});

export type SetupPayload = z.infer<typeof SetupPayloadSchema>;

export interface CommandSpec {
  executable: 'node' | 'cf';
  args: string[];
  cwd: string;
  stdin?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(spec: CommandSpec): Promise<CommandResult>;
}

export interface LocalDevVarsStatus {
  exists: boolean;
  hasToken: boolean;
  tokenLength: number;
  tokenHint: string | null;
  allowedOrigins: string;
  allowedHostnames: string;
  allowPrivateWebhooks: boolean;
}

export interface CloudflareStatus {
  workerName: string;
  authenticated: boolean;
  identity: string | null;
  accounts: CloudflareAccount[];
  selectedAccountId: string | null;
  boundSecrets: string[];
  cliError: string | null;
  local: LocalDevVarsStatus;
}

export interface OperationStepResult {
  step: string;
  exitCode: number;
  output: string;
}

export interface SetupActionResult {
  ok: boolean;
  message: string;
  steps: OperationStepResult[];
  savedLocal?: boolean;
  local?: LocalDevVarsStatus;
}

export function detectWorkerName(projectRoot: string): string {
  const cfgPath = join(projectRoot, 'cloudflare.config.ts');
  if (!existsSync(cfgPath)) {
    return DEFAULT_WORKER_NAME;
  }
  try {
    const content = readFileSync(cfgPath, 'utf8');
    const match = /name\s*:\s*['"]([a-z0-9][a-z0-9-]{0,62})['"]/.exec(content);
    return match ? match[1] : DEFAULT_WORKER_NAME;
  } catch {
    return DEFAULT_WORKER_NAME;
  }
}

export function maskSecretHint(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) {
    return `${'*'.repeat(secret.length)} (${secret.length} chars)`;
  }
  return `${secret.slice(0, 4)}…${secret.slice(-4)} (${secret.length} chars)`;
}

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  const unique = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))];
  unique.sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function parseDevVars(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const val = unquoteEnvValue(trimmed.slice(eqIndex + 1));
    result[key] = val;
  }
  return result;
}

function formatEnvValue(val: string): string {
  noControlChars('Valor de .dev.vars')(val);
  if (/[\s#"']/.test(val) || val === '') {
    const escaped = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return val;
}

export function serializeDevVars(vars: Record<string, string>): string {
  const lines = [
    '# Variables locales para Cloudflare Workers (generado por cf:setup — NO subir a git)',
  ];
  for (const [key, val] of Object.entries(vars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Nombre de variable inválido "${key}".`);
    }
    lines.push(`${key}=${formatEnvValue(val)}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function readLocalDevVarsStatus(
  projectRoot: string,
): Promise<LocalDevVarsStatus> {
  const filePath = join(projectRoot, '.dev.vars');
  if (!existsSync(filePath)) {
    return {
      exists: false,
      hasToken: false,
      tokenLength: 0,
      tokenHint: null,
      allowedOrigins: '',
      allowedHostnames: '',
      allowPrivateWebhooks: false,
    };
  }

  const raw = await readFile(filePath, 'utf8');
  const vars = parseDevVars(raw);
  const token = vars.MCP_API_TOKEN ?? '';

  return {
    exists: true,
    hasToken: token.length > 0,
    tokenLength: token.length,
    tokenHint: token.length > 0 ? maskSecretHint(token) : null,
    allowedOrigins: vars.ALLOWED_ORIGINS ?? '',
    allowedHostnames: vars.ALLOWED_HOSTNAMES ?? '',
    allowPrivateWebhooks: vars.ALLOW_PRIVATE_WEBHOOKS === 'true',
  };
}

export async function writeLocalDevVars(
  projectRoot: string,
  payload: SetupPayload,
): Promise<LocalDevVarsStatus> {
  const filePath = join(projectRoot, '.dev.vars');
  const existing = existsSync(filePath)
    ? parseDevVars(await readFile(filePath, 'utf8'))
    : {};

  const next: Record<string, string> = {
    ...existing,
    MCP_API_TOKEN: noControlChars('MCP_API_TOKEN')(payload.token),
  };

  if (payload.allowedOrigins && payload.allowedOrigins.trim() !== '') {
    next.ALLOWED_ORIGINS = noControlChars('ALLOWED_ORIGINS')(payload.allowedOrigins.trim());
  } else {
    delete next.ALLOWED_ORIGINS;
  }

  if (payload.allowedHostnames && payload.allowedHostnames.trim() !== '') {
    next.ALLOWED_HOSTNAMES = noControlChars('ALLOWED_HOSTNAMES')(payload.allowedHostnames.trim());
  } else {
    delete next.ALLOWED_HOSTNAMES;
  }

  if (payload.allowPrivateWebhooks) {
    next.ALLOW_PRIVATE_WEBHOOKS = 'true';
  } else {
    delete next.ALLOW_PRIVATE_WEBHOOKS;
  }

  const serialized = serializeDevVars(next);
  await writeFile(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
  return readLocalDevVarsStatus(projectRoot);
}

function resolveCfEntryPoint(cwd: string): string | null {
  const localCfDir = join(cwd, 'node_modules', 'cf');
  const localPkg = join(localCfDir, 'package.json');
  if (existsSync(localPkg)) {
    try {
      const parsed = JSON.parse(readFileSync(localPkg, 'utf8')) as {
        bin?: string | Record<string, string>;
      };
      const relBin =
        typeof parsed.bin === 'string'
          ? parsed.bin
          : parsed.bin?.cf ?? './bin/cf';
      const resolved = resolve(localCfDir, relBin);
      if (existsSync(resolved)) {
        return resolved;
      }
    } catch {
      // Fallback below
    }
  }
  const localFallback = join(localCfDir, 'bin', 'cf');
  if (existsSync(localFallback)) {
    return localFallback;
  }

  if (process.platform === 'win32' && process.env.APPDATA) {
    const candidate = join(process.env.APPDATA, 'npm', 'node_modules', 'cf', 'bin', 'cf');
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  const pathEntries = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  for (const dir of pathEntries) {
    if (!dir) continue;
    const candidate = join(dir, 'node_modules', 'cf', 'bin', 'cf');
    if (existsSync(candidate)) {
      return candidate;
    }
    const siblingModule = resolve(dir, '..', 'node_modules', 'cf', 'bin', 'cf');
    if (existsSync(siblingModule)) {
      return siblingModule;
    }
  }
  return null;
}

export function createDefaultCommandRunner(): CommandRunner {
  return {
    run(spec: CommandSpec): Promise<CommandResult> {
      return new Promise((resolvePromise, rejectPromise) => {
        let command: string;
        let args: string[];
        let useShell = false;

        if (spec.executable === 'node') {
          command = process.execPath;
          args = spec.args;
        } else {
          const cfEntry = resolveCfEntryPoint(spec.cwd);
          if (cfEntry) {
            command = process.execPath;
            args = [cfEntry, ...spec.args];
          } else if (process.platform === 'win32') {
            command = 'cf.cmd';
            args = spec.args;
            useShell = true;
          } else {
            command = 'cf';
            args = spec.args;
          }
        }

        const child = spawn(command, args, {
          cwd: spec.cwd,
          shell: useShell,
          env: spec.env ? { ...process.env, ...spec.env } : process.env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let settled = false;

        const appendBounded = (
          current: string,
          chunk: Buffer,
          wasTruncated: boolean,
        ): { text: string; truncated: boolean } => {
          if (wasTruncated) return { text: current, truncated: true };
          const combined = current + chunk.toString('utf8');
          if (Buffer.byteLength(combined, 'utf8') > MAX_OUTPUT_BYTES) {
            return {
              text: `${combined.slice(0, MAX_OUTPUT_BYTES)}\n[...salida truncada...]`,
              truncated: true,
            };
          }
          return { text: combined, truncated: false };
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          const res = appendBounded(stdout, chunk, stdoutTruncated);
          stdout = res.text;
          stdoutTruncated = res.truncated;
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          const res = appendBounded(stderr, chunk, stderrTruncated);
          stderr = res.text;
          stderrTruncated = res.truncated;
        });

        const timeoutMs = spec.timeoutMs ?? 60_000;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill('SIGTERM');
          rejectPromise(new Error(`El comando "${spec.executable} ${spec.args[0] ?? ''}" excedió ${timeoutMs} ms.`));
        }, timeoutMs);

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectPromise(err);
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolvePromise({
            exitCode: code ?? 1,
            stdout,
            stderr,
          });
        });

        if (spec.stdin !== undefined) {
          child.stdin?.end(spec.stdin, 'utf8');
        } else {
          child.stdin?.end();
        }
      });
    },
  };
}

function buildSecretEntries(payload: SetupPayload): Record<string, string> {
  const entries: Record<string, string> = {
    MCP_API_TOKEN: payload.token,
  };
  if (payload.allowedOrigins && payload.allowedOrigins.trim() !== '') {
    entries.ALLOWED_ORIGINS = payload.allowedOrigins.trim();
  }
  if (payload.allowedHostnames && payload.allowedHostnames.trim() !== '') {
    entries.ALLOWED_HOSTNAMES = payload.allowedHostnames.trim();
  }
  entries.ALLOW_PRIVATE_WEBHOOKS = payload.allowPrivateWebhooks ? 'true' : 'false';
  return entries;
}

function extractIdentityLine(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const emailMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(text);
  if (emailMatch) return emailMatch[1];
  return lines[0].slice(0, 140);
}

function parseSecretNamesOutput(text: string): string[] {
  const knownCandidates = [
    'MCP_API_TOKEN',
    'ALLOWED_ORIGINS',
    'ALLOWED_HOSTNAMES',
    'ALLOW_UNAUTHENTICATED_DEV',
    'ALLOW_PRIVATE_WEBHOOKS',
  ];
  const found = new Set<string>();

  const trimmed = text.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { result?: unknown }).result)
          ? (parsed as { result: unknown[] }).result
          : [];
      for (const item of list) {
        if (typeof item === 'string') {
          found.add(item);
        } else if (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string') {
          found.add((item as { name: string }).name);
        }
      }
      if (found.size > 0) return [...found];
    } catch {
      // Fallback to text scan
    }
  }

  for (const name of knownCandidates) {
    if (new RegExp(`\\b${name}\\b`).test(text)) {
      found.add(name);
    }
  }
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9_]{2,63})\b/g)) {
    const token = match[1];
    if (token === 'NAME' || token === 'TYPE' || token === 'SECRET' || token === 'TEXT') {
      continue;
    }
    if (token.includes('_')) {
      found.add(token);
    }
  }
  return [...found];
}

function parseWhoamiOutput(text: string): {
  identity: string | null;
  accounts: CloudflareAccount[];
} {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        email?: unknown;
        accounts?: Array<{ id?: unknown; name?: unknown }>;
      };
      const email =
        typeof parsed.email === 'string' && parsed.email.trim() !== ''
          ? parsed.email.trim()
          : null;
      const accounts: CloudflareAccount[] = [];
      if (Array.isArray(parsed.accounts)) {
        for (const acc of parsed.accounts) {
          if (
            acc &&
            typeof acc.id === 'string' &&
            ACCOUNT_ID_RE.test(acc.id.trim())
          ) {
            accounts.push({
              id: acc.id.trim(),
              name:
                typeof acc.name === 'string' && acc.name.trim() !== ''
                  ? acc.name.trim()
                  : acc.id.trim(),
            });
          }
        }
      }
      if (email || accounts.length > 0) {
        return { identity: email, accounts };
      }
    } catch {
      // Fallback to text extraction below
    }
  }
  return { identity: extractIdentityLine(text), accounts: [] };
}

function resolveAccountId(
  requestedAccountId?: string,
  accounts: CloudflareAccount[] = [],
): string | null {
  const candidate = requestedAccountId?.trim();
  if (candidate && ACCOUNT_ID_RE.test(candidate)) {
    if (
      accounts.length === 0 ||
      accounts.some((a) => a.id.toLowerCase() === candidate.toLowerCase())
    ) {
      return candidate;
    }
  }
  const envAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (envAccount && ACCOUNT_ID_RE.test(envAccount)) {
    return envAccount;
  }
  if (accounts.length === 1) {
    return accounts[0].id;
  }
  return null;
}

export async function checkCloudflareStatus(
  projectRoot: string,
  workerName: string,
  runner: CommandRunner,
  requestedAccountId?: string,
): Promise<CloudflareStatus> {
  const safeWorker = WORKER_NAME_RE.test(workerName) ? workerName : detectWorkerName(projectRoot);
  const local = await readLocalDevVarsStatus(projectRoot);

  let authenticated = false;
  let identity: string | null = null;
  let accounts: CloudflareAccount[] = [];
  let selectedAccountId: string | null = null;
  let boundSecrets: string[] = [];
  let cliError: string | null = null;

  try {
    const whoami = await runner.run({
      executable: 'cf',
      args: ['auth', 'whoami'],
      cwd: projectRoot,
      timeoutMs: 12_000,
    });
    const combinedWho = `${whoami.stdout}\n${whoami.stderr}`.trim();
    if (whoami.exitCode === 0) {
      authenticated = true;
      const parsedWho = parseWhoamiOutput(whoami.stdout || combinedWho);
      identity = parsedWho.identity;
      accounts = parsedWho.accounts;
      selectedAccountId = resolveAccountId(requestedAccountId, accounts);

      if (accounts.length <= 1 || selectedAccountId !== null) {
        const listRes = await runner.run({
          executable: 'cf',
          args: ['workers', 'secrets', 'list', '--worker', safeWorker],
          cwd: projectRoot,
          env: selectedAccountId ? { CLOUDFLARE_ACCOUNT_ID: selectedAccountId } : undefined,
          timeoutMs: 12_000,
        });
        if (listRes.exitCode === 0) {
          boundSecrets = parseSecretNamesOutput(`${listRes.stdout}\n${listRes.stderr}`);
        }
      }
    } else {
      cliError = combinedWho || 'Sesión de Cloudflare no iniciada (ejecuta "cf auth login").';
    }
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }

  return {
    workerName: safeWorker,
    authenticated,
    identity,
    accounts,
    selectedAccountId,
    boundSecrets,
    cliError,
    local,
  };
}

async function reconcileSecretNames(projectRoot:string,payload:SetupPayload,runner:CommandRunner,steps:OperationStepResult[]):Promise<boolean>{
 const script=resolve(projectRoot,'node_modules','wrangler','bin','wrangler.js');
 const account=resolveAccountId(payload.accountId),env=account?{CLOUDFLARE_ACCOUNT_ID:account}:undefined;
 const desired=buildSecretEntries(payload),managed=['MCP_API_TOKEN','ALLOWED_ORIGINS','ALLOWED_HOSTNAMES','ALLOW_PRIVATE_WEBHOOKS'];
 const list=()=>runner.run({executable:'node',args:[script,'secret','list','--name',payload.workerName],cwd:projectRoot,env,timeoutMs:45000});
 const before=await list();if(before.exitCode!==0){steps.push({step:'verify managed secrets',exitCode:1,output:'No se pudo consultar el inventario de secretos.'});return false;}
 const names=parseSecretNamesOutput(before.stdout);
 for(const key of managed.filter(key=>!(key in desired)&&names.includes(key))){
  const deleted=await runner.run({executable:'node',args:[script,'secret','delete',key,'--name',payload.workerName,'--force'],cwd:projectRoot,env,timeoutMs:45000});
  steps.push({step:`wrangler secret delete ${key}`,exitCode:deleted.exitCode,output:deleted.exitCode===0?'Eliminado.':'No se pudo eliminar.'});if(deleted.exitCode!==0)return false;
 }
 const after=await list();if(after.exitCode!==0)return false;
 const actual=new Set(parseSecretNamesOutput(after.stdout));
 const valid=managed.every(key=>actual.has(key)===(key in desired));
 steps.push({step:'verify managed secrets',exitCode:valid?0:1,output:valid?'Inventario verificado sin leer valores.':'El inventario remoto no coincide con la configuración solicitada.'});return valid;
}

export async function pushSecretsToWorker(
  projectRoot: string,
  payload: SetupPayload,
  runner: CommandRunner,
): Promise<SetupActionResult> {
  const entries = buildSecretEntries(payload);
  const secretValues = Object.values(entries);
  const wranglerScript = resolve(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

  if (!existsSync(wranglerScript)) {
    return {
      ok: false,
      message: 'No se encontró node_modules/wrangler/bin/wrangler.js. Ejecuta npm install primero.',
      steps: [],
    };
  }

  const effectiveAccountId = resolveAccountId(payload.accountId);
  if(!WORKER_NAME_RE.test(payload.workerName))return {ok:false,message:'Nombre de Worker inválido.',steps:[]};
  const cmdEnv = { ...(effectiveAccountId ? { CLOUDFLARE_ACCOUNT_ID: effectiveAccountId } : {}), AGENTBASE_SETUP_WORKER_NAME:payload.workerName };
  const steps: OperationStepResult[] = [];

  for (const [key, value] of Object.entries(entries)) {
    const res = await runner.run({
      executable: 'node',
      args: [wranglerScript, 'secret', 'put', key, '--name', payload.workerName],
      cwd: projectRoot,
      stdin: value,
      env: cmdEnv,
      timeoutMs: 45_000,
    });
    const sanitizedOutput = redactSecrets(
      `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim(),
      secretValues,
    );
    steps.push({
      step: `wrangler secret put ${key}`,
      exitCode: res.exitCode,
      output: sanitizedOutput,
    });

    if (res.exitCode !== 0) {
      const multiAccMsg = /more than one account/i.test(sanitizedOutput)
        ? ' Tienes varias cuentas de Cloudflare: selecciona una en el desplegable "Cuenta de Cloudflare".'
        : '';
      return {
        ok: false,
        message: `Falló al subir el secreto ${key} al Worker "${payload.workerName}".${multiAccMsg}`,
        steps,
      };
    }
  }

  if(!await reconcileSecretNames(projectRoot,payload,runner,steps))return {ok:false,message:'La configuración remota no quedó verificada; revisa los pasos aplicados.',steps};
  let savedLocal = false;
  let local: LocalDevVarsStatus | undefined;
  if (payload.alsoSaveLocal) {
    local = await writeLocalDevVars(projectRoot, payload);
    savedLocal = true;
  }

  return {
    ok: true,
    message: `Secretos cifrados subidos correctamente a "${payload.workerName}" (${Object.keys(entries).join(', ')}).`,
    steps,
    savedLocal,
    local,
  };
}

export async function buildAndDeployWithSecrets(
  projectRoot: string,
  payload: SetupPayload,
  runner: CommandRunner,
): Promise<SetupActionResult> {
  const entries = buildSecretEntries(payload);
  const secretValues = Object.values(entries);
  const cfWranglerScript = resolve(
    projectRoot,
    'node_modules',
    'wrangler',
    'bin',
    'cf-wrangler.js',
  );

  if (!existsSync(cfWranglerScript)) {
    return {
      ok: false,
      message: 'No se encontró node_modules/wrangler/bin/cf-wrangler.js. Ejecuta npm install primero.',
      steps: [],
    };
  }

  const effectiveAccountId = resolveAccountId(payload.accountId);
  if(!WORKER_NAME_RE.test(payload.workerName))return {ok:false,message:'Nombre de Worker inválido.',steps:[]};
  const cmdEnv = { ...(effectiveAccountId ? { CLOUDFLARE_ACCOUNT_ID: effectiveAccountId } : {}), AGENTBASE_SETUP_WORKER_NAME:payload.workerName };
  const steps: OperationStepResult[] = [];

  const buildRes = await runner.run({
    executable: 'node',
    args: [cfWranglerScript, 'build'],
    cwd: projectRoot,
    env: cmdEnv,
    timeoutMs: 90_000,
  });
  steps.push({
    step: 'cf-wrangler build',
    exitCode: buildRes.exitCode,
    output: redactSecrets(
      `${buildRes.stdout}${buildRes.stderr ? `\n${buildRes.stderr}` : ''}`.trim(),
      secretValues,
    ),
  });

  if (buildRes.exitCode !== 0) {
    return {
      ok: false,
      message: 'Falló la compilación del Worker con cf-wrangler build.',
      steps,
    };
  }

  const manifestPath=join(projectRoot,'.cloudflare','output','v1','workers','default','worker.config.json');
  let manifest:{name?:string;env?:Record<string,{worker?:string}>};
  try{manifest=JSON.parse(await readFile(manifestPath,'utf8'));}catch{return {ok:false,message:'No se pudo verificar el manifiesto construido.',steps};}
  if(manifest.name!==payload.workerName||manifest.env?.AIRTABLE_MCP?.worker!==payload.workerName)return {ok:false,message:'El manifiesto apunta a otro Worker; no se desplegó.',steps};
  const cfDir = join(projectRoot, '.cloudflare');
  await mkdir(cfDir, { recursive: true });
  const digest = createHash('sha256').update(randomUUID()).digest('hex').slice(0, 12);
  const relativeSecretsFile = `.cloudflare/.tmp-secrets-${digest}.json`;
  const absSecretsFile = join(projectRoot, relativeSecretsFile);

  await writeFile(absSecretsFile, `${JSON.stringify(entries, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  try {
    const deployRes = await runner.run({
      executable: 'cf',
      args: ['deploy', '--prebuilt', '--worker', payload.workerName, '--secrets-file', relativeSecretsFile],
      cwd: projectRoot,
      env: cmdEnv,
      timeoutMs: 120_000,
    });
    const sanitizedDeploy = redactSecrets(
      `${deployRes.stdout}${deployRes.stderr ? `\n${deployRes.stderr}` : ''}`.trim(),
      secretValues,
    );
    steps.push({
      step: 'cf deploy --prebuilt --secrets-file',
      exitCode: deployRes.exitCode,
      output: sanitizedDeploy,
    });

    if (deployRes.exitCode !== 0) {
      const multiAccMsg = /more than one account/i.test(sanitizedDeploy)
        ? ' Tienes varias cuentas de Cloudflare: selecciona una en el desplegable "Cuenta de Cloudflare".'
        : '';
      return {
        ok: false,
        message: `Falló el despliegue con cf deploy --prebuilt --secrets-file.${multiAccMsg}`,
        steps,
      };
    }
    if(!sanitizedDeploy.includes(payload.workerName))return {ok:false,message:'Cloudflare terminó el comando, pero su salida no confirma el Worker solicitado.',steps};
  } finally {
    await unlink(absSecretsFile).catch(() => {});
  }

  if(!await reconcileSecretNames(projectRoot,payload,runner,steps))return {ok:false,message:'Despliegue realizado; la configuración remota no quedó verificada.',steps};
  let savedLocal = false;
  let local: LocalDevVarsStatus | undefined;
  if (payload.alsoSaveLocal) {
    local = await writeLocalDevVars(projectRoot, payload);
    savedLocal = true;
  }

  return {
    ok: true,
    message: `Worker "${payload.workerName}" compilado y desplegado con secretos en Cloudflare.`,
    steps,
    savedLocal,
    local,
  };
}
