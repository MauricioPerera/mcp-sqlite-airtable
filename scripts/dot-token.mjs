import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const USAGE = `Uso: npm run --silent dot:token -- --url <URL /mcp> --base <id> --table <slug> [--ttl-minutes <30>]
MCP_API_TOKEN debe estar disponible en el entorno del proceso. No lo pases por argumentos.
La salida estándar contiene solo el token temporal; caducidad e ID se muestran en stderr.`;

class SetupError extends Error {}

function endpoint(input) {
  let url;
  try { url = new URL(input); } catch { throw new SetupError('Indicá una URL completa de AgentBase.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      || !url.pathname.endsWith('/mcp') || url.username || url.password || url.search || url.hash) {
    throw new SetupError('Usá una URL HTTPS terminada en /mcp, sin credenciales ni parámetros. HTTP se permite solo en loopback.');
  }
  return url;
}

function identifiers(baseId, table) {
  if (![baseId, table].every((value) => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(value) && !value.includes('__'))) {
    throw new SetupError('Indicá el ID de la base y el slug de la tabla existente, no sus nombres visibles ni comodines.');
  }
}

function exact(items, expected) {
  return Array.isArray(items) && items.length === expected.length && expected.every((x) => items.includes(x));
}

async function connect(url, token) {
  const c = new Client({ name: 'agentbase-dot-token', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' },
    fetch: (input, init) => fetch(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    }),
  });
  try {
    await c.connect(transport);
    return c;
  } catch {
    await c.close().catch(() => {});
    throw new SetupError('No se pudo conectar al MCP de AgentBase. Revisá la URL y la credencial del entorno.');
  }
}

async function call(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 8000 });
    if (!result.isError && result.structuredContent) return result.structuredContent;
  } catch {
    // Do not print upstream error bodies: a server can reflect supplied credentials.
  }
  throw new SetupError(`AgentBase rechazó ${name}. Revisá la base, la tabla y los permisos de administración.`);
}

export async function createDotToken({ url, baseId, table, ttlMinutes = 30, adminToken }) {
  const target = endpoint(url);
  identifiers(baseId, table);
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 120) {
    throw new SetupError('--ttl-minutes debe ser un entero entre 5 y 120.');
  }
  if (!adminToken?.trim()) throw new SetupError('Falta MCP_API_TOKEN en el entorno de este proceso.');

  const admin = await connect(target, adminToken.trim());
  let created;
  let verified;
  try {
    const schema = await call(admin, 'at_get_base_schema', { baseId });
    const physicalTable = schema.tables?.find((item) => item.slug === table)?.physicalTable;
    if (typeof physicalTable !== 'string' || !physicalTable) {
      throw new SetupError('No encontré esa tabla en la base indicada. No creé una credencial.');
    }
    const name = `dot-${randomBytes(8).toString('hex')}`;
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    created = await call(admin, 'auth_create_user', {
      name, role: 'custom', expiresAt,
      description: 'Token temporal para leer y recibir eventos de una tabla en ChatGPT Dot.',
      permissions: { actions: ['read', 'events'], allowedBases: [baseId], allowedTables: [physicalTable], allowRawSql: false },
    });
    if (typeof created.token !== 'string' || !created.token.startsWith('mcp_u_') || !created.user?.id) {
      throw new SetupError('AgentBase no devolvió la credencial esperada.');
    }
    const limited = await connect(target, created.token);
    try {
      const { principal } = await call(limited, 'auth_whoami', {});
      const p = principal?.permissions;
      if (principal?.id !== created.user.id || principal?.isRootAdmin || p?.allowRawSql !== false
          || !exact(p?.actions, ['read', 'events']) || !exact(p?.allowedBases, [baseId])
          || !exact(p?.allowedTables, [physicalTable]) || !exact(p?.tableRules, [])) {
        throw new SetupError('No pude verificar que el token tenga únicamente el alcance esperado.');
      }
      verified = true;
    } finally {
      await limited.close().catch(() => {});
    }
    return { token: created.token, userId: created.user.id, expiresAt, physicalTable };
  } finally {
    if (created?.user?.id && !verified) {
      try {
        const result = await call(admin, 'auth_update_user', { user: created.user.id, enabled: false });
        if (result.user?.enabled !== false) throw new Error('disable not confirmed');
      } catch {
        console.error('No pude desactivar el usuario de prueba automáticamente. Revocá este identificador:', created.user.id);
      }
    }
    await admin.close().catch(() => {});
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      url: { type: 'string' }, base: { type: 'string' }, table: { type: 'string' },
      'ttl-minutes': { type: 'string', default: '30' }, help: { type: 'boolean', short: 'h' },
    } }));
  } catch {
    throw new SetupError(`Argumentos no válidos.\n${USAGE}`);
  }
  if (values.help) { console.log(USAGE); return; }
  if (!/^\d+$/.test(values['ttl-minutes'])) throw new SetupError('--ttl-minutes debe ser un entero entre 5 y 120.');
  const { token, userId, expiresAt, physicalTable } = await createDotToken({
    url: values.url, baseId: values.base, table: values.table,
    ttlMinutes: Number(values['ttl-minutes']), adminToken: process.env.MCP_API_TOKEN,
  });
  console.error(`Usuario: ${userId} | Tabla: ${physicalTable} | Vence: ${expiresAt}`);
  process.stdout.write(`${token}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof SetupError ? error.message : 'No se pudo generar el token de AgentBase.');
    process.exitCode = 1;
  });
}
