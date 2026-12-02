import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSetupServer } from './setupServer.js';

export interface SetupCliConfig {
  port: number;
  openBrowser: boolean;
}

export function parseSetupCliArgs(argv: string[]): SetupCliConfig {
  let port = 3456;
  let openBrowser = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') {
      openBrowser = false;
      continue;
    }
    if (arg === '--port') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Falta valor para --port.');
      }
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Puerto inválido "${next}". Debe estar entre 0 y 65535.`);
      }
      port = parsed;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Flag desconocida en setup: "${arg}". Usa --port <n> o --no-open.`);
    }
  }

  return { port, openBrowser };
}

function tryOpenBrowser(url: string): void {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {
      // Non-fatal in headless environments
    });
    child.unref();
  } catch {
    // Non-fatal in headless environments
  }
}

export async function runSetupCli(argv = process.argv.slice(2)): Promise<void> {
  const config = parseSetupCliArgs(argv);

  let exiting = false;
  const exitCleanly = () => {
    if (exiting) return;
    exiting = true;
    process.exit(0);
  };

  const handle = await startSetupServer({
    port: config.port,
    onShutdown: () => {
      console.error('[mcp-setup] Interfaz local cerrada.');
      exitCleanly();
    },
  });

  console.error('');
  console.error('============================================================');
  console.error('  Interfaz local de configuración MCP Cloudflare lista');
  console.error(`  Abre en tu navegador: ${handle.url}`);
  console.error('  Enlazado únicamente en 127.0.0.1 (protegido por CSRF/Origin)');
  console.error('============================================================');
  console.error('');

  if (config.openBrowser) {
    tryOpenBrowser(handle.url);
  }

  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    console.error('[mcp-setup] Cerrando servidor de configuración...');
    await handle.close().catch(() => {});
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runSetupCli().catch((err) => {
    console.error('[mcp-setup] Error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
