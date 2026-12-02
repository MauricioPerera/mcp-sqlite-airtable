#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CrudOperationSchema,
  MatchTargetSchema,
  type CrudOperation,
  type FilterCondition,
  type MatchTarget,
} from '../types.js';
import {
  EventLogClient,
  type EventClientMode,
  parseFilterArg,
} from './eventLogClient.js';
import { EventLogWriter, type LogFormat } from './logWriter.js';

export interface ClientCliConfig {
  url: string;
  mode: EventClientMode;
  table: string;
  operations: CrudOperation[];
  filters: FilterCondition[];
  changedFields?: string[];
  matchTarget: MatchTarget;
  outputPath?: string;
  format: LogFormat;
  cursor?: string;
  reconnect: boolean;
  token?: string;
  workspaceId?: string;
}

function printHelp(): void {
  console.error(
    [
      'Cliente MCP 2026-07-28 para captura de logs SQLite (100% eventos, sin polling)',
      '',
      'Opciones:',
      '  --url <http://.../mcp>          URL del endpoint MCP (env: MCP_URL, por defecto: http://127.0.0.1:3000/mcp)',
      '  --mode <stream|listen>          Modo push: "stream" (SEP-3415 events/stream) o "listen" (subscriptions/listen)',
      '  --table <nombre|*>              Tabla a observar o "*" para todas (por defecto: *)',
      '  --ops <op1,op2>                 Operaciones: create,update,delete (por defecto: create,update,delete)',
      '  --filter <col:op:valor>         Filtro por columna (repetible). Ej: --filter status:eq:paid --filter deleted_at:is_null',
      '  --changed-fields <c1,c2>        En update, solo disparar si cambió alguna de estas columnas',
      '  --match-target <any|after|before>  Snapshot donde evaluar filtros en update (por defecto: any)',
      '  --output <ruta>                 Archivo donde guardar los logs (modo append)',
      '  --format <pretty|jsonl>         Formato de salida (por defecto: pretty)',
      '  --cursor <cursor>               Cursor inicial opcional (modo stream)',
      '  --token <secreto>               Token Bearer para servidores protegidos (env: MCP_API_TOKEN)',
      '  --workspace <id>                Workspace objetivo en Cloudflare Workers (cabecera X-Workspace-Id, env: MCP_WORKSPACE_ID)',
      '  --no-reconnect                  Desactiva reconexión automática',
      '  -h, --help                      Muestra esta ayuda',
    ].join('\n'),
  );
}

export function parseClientCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ClientCliConfig {
  let url = env.MCP_URL ?? 'http://127.0.0.1:3000/mcp';
  let mode: EventClientMode = 'stream';
  let table = '*';
  let operations: CrudOperation[] = ['create', 'update', 'delete'];
  const filters: FilterCondition[] = [];
  let changedFields: string[] | undefined;
  let matchTarget: MatchTarget = 'any';
  let outputPath: string | undefined;
  let format: LogFormat = 'pretty';
  let cursor: string | undefined;
  let reconnect = true;
  let token: string | undefined = env.MCP_API_TOKEN || undefined;
  let workspaceId: string | undefined = env.MCP_WORKSPACE_ID || undefined;

  const requireValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Falta valor para la opción "${flag}".`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') {
      url = requireValue(arg, i++);
    } else if (arg === '--mode') {
      const val = requireValue(arg, i++);
      if (val !== 'stream' && val !== 'listen') {
        throw new Error(`Modo inválido "${val}". Usa "stream" o "listen".`);
      }
      mode = val;
    } else if (arg === '--table') {
      table = requireValue(arg, i++);
    } else if (arg === '--ops') {
      operations = requireValue(arg, i++)
        .split(',')
        .map((op) => CrudOperationSchema.parse(op.trim()));
    } else if (arg === '--filter') {
      filters.push(parseFilterArg(requireValue(arg, i++)));
    } else if (arg === '--changed-fields') {
      changedFields = requireValue(arg, i++)
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
    } else if (arg === '--match-target') {
      matchTarget = MatchTargetSchema.parse(requireValue(arg, i++));
    } else if (arg === '--output') {
      outputPath = resolve(requireValue(arg, i++));
    } else if (arg === '--format') {
      const val = requireValue(arg, i++);
      if (val !== 'pretty' && val !== 'jsonl') {
        throw new Error(`Formato inválido "${val}". Usa "pretty" o "jsonl".`);
      }
      format = val;
    } else if (arg === '--cursor') {
      cursor = requireValue(arg, i++);
    } else if (arg === '--token') {
      token = requireValue(arg, i++);
    } else if (arg === '--workspace') {
      workspaceId = requireValue(arg, i++);
    } else if (arg === '--no-reconnect') {
      reconnect = false;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Argumento desconocido o incompleto: "${arg}". Usa --help para ver opciones.`);
    }
  }

  return {
    url,
    mode,
    table,
    operations,
    filters,
    changedFields,
    matchTarget,
    outputPath,
    format,
    cursor,
    reconnect,
    token,
    workspaceId,
  };
}

async function main(): Promise<void> {
  const config = parseClientCliArgs(process.argv.slice(2));
  const writer = new EventLogWriter({
    outputPath: config.outputPath,
    format: config.format,
    stdout: true,
  });

  const client = new EventLogClient({
    url: config.url,
    mode: config.mode,
    table: config.table,
    operations: config.operations,
    filters: config.filters,
    changedFields: config.changedFields,
    matchTarget: config.matchTarget,
    cursor: config.cursor,
    reconnect: config.reconnect,
    token: config.token,
    workspaceId: config.workspaceId,
  });

  let shuttingDown = false;
  client.on('active', (info: { mode: string; cursor?: string; resourceUri?: string }) => {
    console.error(
      `[mcp-log-client] Escuchando eventos (modo=${info.mode}, tabla=${config.table}, ops=${config.operations.join(',')}${info.resourceUri ? `, uri=${info.resourceUri}` : ''}${info.cursor ? `, cursor=${info.cursor}` : ''})`,
    );
  });

  client.on('event', (occurrence) => {
    writer.write(occurrence);
  });

  client.on('error', (err: Error) => {
    console.error(`[mcp-log-client] Error: ${err.message}`);
  });

  client.on('close', () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void writer
      .close()
      .catch(() => {})
      .finally(() => {
        process.exit(0);
      });
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error('[mcp-log-client] Cerrando suscripción de eventos...');
    await client.stop();
    await writer.close().catch(() => {});
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  await client.start();
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  main().catch((err) => {
    console.error('[mcp-log-client] Error fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
