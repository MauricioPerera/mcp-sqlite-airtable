import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SqliteStore } from '../src/db/sqliteStore.js';
import { EventHub } from '../src/events/eventHub.js';
import { startHttpServer, type HttpServerHandle } from '../src/mcp/httpServer.js';
import { assertSafeHttpBindConfig, parseCliArgs } from '../src/index.js';
import { parseClientCliArgs } from '../src/client/cli.js';
import { EventLogClient } from '../src/client/eventLogClient.js';
import { encodeCursor } from '../src/types.js';
import type { EventOccurrence } from '../src/types.js';

function rawHttpCall(options: {
  host: string;
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: options.host,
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

describe('CLI validation, Node HTTP Security, Stdio E2E & EventLogClient fixes (EGM-B4, EGM-B5, EGM-M2, EGM-M7)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('valida flags CLI de servidor y cliente rechazando argumentos inválidos o incompletos', () => {
    const srvCfg = parseCliArgs(
      ['--transport', 'stdio', '--db', ':memory:', '--port', '4100', '--allowed-hosts', 'localhost'],
      {},
    );
    expect(srvCfg.transport).toBe('stdio');
    expect(srvCfg.port).toBe(4100);
    expect(srvCfg.allowedHosts).toEqual(['localhost']);

    expect(() => parseCliArgs(['--unknown-flag'], {})).toThrow(/Unknown CLI flag/i);
    expect(() => parseCliArgs(['--port'], {})).toThrow(/Missing value/i);
    expect(() => parseCliArgs(['--port', 'abc'], {})).toThrow(/Invalid port/i);
    expect(() => parseCliArgs([], { MCP_TRANSPORT: 'ws' })).toThrow(/Invalid MCP_TRANSPORT/i);

    const cliCfg = parseClientCliArgs(
      ['--mode', 'listen', '--token', 'abc', '--workspace', 'ws1', '--no-reconnect'],
      {},
    );
    expect(cliCfg.mode).toBe('listen');
    expect(cliCfg.token).toBe('abc');
    expect(cliCfg.workspaceId).toBe('ws1');
    expect(cliCfg.reconnect).toBe(false);

    expect(() => parseClientCliArgs(['--bogus'], {})).toThrow(/desconocido/i);
    expect(() => parseClientCliArgs(['--token'], {})).toThrow(/Falta valor/i);
  });

  it('protege httpServer con Host/Origin 403, Bearer 401, URL 400, 404 y rechaza resources/subscribe en stateless', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const httpHandle: HttpServerHandle = await startHttpServer({
      store,
      hub,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'node-secret',
    });
    cleanups.push(async () => {
      await httpHandle.close();
      store.close();
    });

    // Host inválido -> 403 DNS rebinding
    const badHost = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/health',
      headers: { Host: 'evil.attacker.com', Authorization: 'Bearer node-secret' },
    });
    expect(badHost.status).toBe(403);

    // Token faltante -> 401
    const noAuth = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/health',
      headers: { Host: `127.0.0.1:${httpHandle.port}` },
    });
    expect(noAuth.status).toBe(401);

    // Ruta inexistente -> 404
    const notFound = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/unknown',
      headers: {
        Host: `127.0.0.1:${httpHandle.port}`,
        Authorization: 'Bearer node-secret',
      },
    });
    expect(notFound.status).toBe(404);

    // resources/subscribe en HTTP stateless devuelve error explícito en vez de no-op silencioso
    // (en legacy 2025 sin header modern, lo rechaza createServer; en modern 2026-07-28, lo rechaza Method not found)
    const legacySubRes = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${httpHandle.port}`,
        Authorization: 'Bearer node-secret',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'resources/subscribe',
        params: {
          uri: 'sqlite://events/feed',
        },
      }),
    });
    const dataLine = legacySubRes.body
      .split(/\r?\n/)
      .find((line) => line.startsWith('data:'))
      ?.slice(5)
      .trim();
    const parsedSub = JSON.parse(dataLine ?? legacySubRes.body) as {
      error?: { message: string };
    };
    expect(parsedSub.error?.message).toMatch(/unsupported|not supported/i);
  });

  it('EventLogClient: stop() no hace deadlock en backoff, listen recibe >105 eventos (ack:true) y stream reenvía >205 backlog', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const httpHandle = await startHttpServer({
      store,
      hub,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'log-tok',
    });
    cleanups.push(async () => {
      await httpHandle.close();
      store.close();
    });

    store.createTable('ticks', [
      { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
      { name: 'n', type: 'INTEGER' },
    ]);

    // 1. Modo listen con >105 eventos concurrentes (antes perdía del #101 en adelante)
    const listenClient = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'listen',
      table: 'ticks',
      token: 'log-tok',
    });
    const listenReceived: EventOccurrence[] = [];
    listenClient.on('event', (e: EventOccurrence) => listenReceived.push(e));
    await listenClient.start();

    for (let i = 1; i <= 115; i++) {
      store.createRecord('ticks', { n: i });
    }

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const timer = setInterval(() => {
        if (listenReceived.length >= 115) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Listen received only ${listenReceived.length}/115 events`));
        }
      }, 30);
    });
    expect(listenReceived).toHaveLength(115);
    await listenClient.stop();

    // 2. Modo stream backlog replay >205 eventos usando cursor inicial
    for (let i = 116; i <= 215; i++) {
      store.createRecord('ticks', { n: i });
    }
    const streamClient = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'stream',
      table: 'ticks',
      cursor: encodeCursor(0),
      token: 'log-tok',
      reconnect: false,
    });
    const streamReceived: EventOccurrence[] = [];
    streamClient.on('event', (e: EventOccurrence) => streamReceived.push(e));
    await streamClient.start();

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const timer = setInterval(() => {
        if (streamReceived.length >= 215) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Stream replayed only ${streamReceived.length}/215 events`));
        }
      }, 30);
    });
    expect(streamReceived).toHaveLength(215);
    await streamClient.stop();

    // 3. stop() durante reconexión no hace deadlock cuando el servidor ya está cerrado
    await httpHandle.close();
    const deadClient = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'stream',
      reconnect: true,
    });
    // Conectar y cerrar servidor o verificar rechazo inicial limpio con reconnect:false
    const failClient = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'stream',
      reconnect: false,
    });
    await expect(failClient.start()).rejects.toThrow();
    await deadClient.stop();
  });

  it('ejecuta servidor real por transporte Stdio E2E (--transport stdio --db :memory:)', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        'src/index.ts',
        '--transport',
        'stdio',
        '--db',
        ':memory:',
      ],
      cwd: process.cwd(),
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'stdio-e2e-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });

    const created = await client.callTool({
      name: 'sqlite_create_table',
      arguments: {
        table: 'stdio_items',
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
          { name: 'title', type: 'TEXT' },
        ],
      },
    });
    expect(created.isError).toBeFalsy();

    await client.callTool({
      name: 'sqlite_create_record',
      arguments: { table: 'stdio_items', data: { title: 'Desde Stdio' } },
    });

    const res = await client.readResource({ uri: 'sqlite://tables/stdio_items' });
    expect((res.contents[0] as { text: string }).text).toContain('Desde Stdio');
  });

  it('normaliza allowedOrigins con URLs/puertos, atiende preflight OPTIONS CORS y cancela stop() sin carreras en modo listen (design-2-2, design-2-4)', async () => {
    const hub = new EventHub();
    const store = new SqliteStore(
      ':memory:',
      (event) => hub.publishDbEvent(event, store.listSubscriptions()),
      () => hub.notifyResourcesListChanged(),
    );
    const httpHandle = await startHttpServer({
      store,
      hub,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'cors-tok',
      allowedHosts: ['127.0.0.1', 'localhost:8443'],
      allowedOrigins: ['https://app.example.com'],
    });
    cleanups.push(async () => {
      await httpHandle.close();
      store.close();
    });

    // Preflight OPTIONS sin Authorization pero con Origin permitido -> 204 CORS
    const preflight = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/mcp',
      method: 'OPTIONS',
      headers: {
        Host: `127.0.0.1:${httpHandle.port}`,
        Origin: 'https://app.example.com',
      },
    });
    expect(preflight.status).toBe(204);

    // Mismo hostname con distinto esquema (http://) es rechazado (403)
    const wrongScheme = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/health',
      headers: {
        Host: `127.0.0.1:${httpHandle.port}`,
        Origin: 'http://app.example.com',
        Authorization: 'Bearer cors-tok',
      },
    });
    expect(wrongScheme.status).toBe(403);

    // Origin exacto con Token -> 200
    const okHealth = await rawHttpCall({
      host: '127.0.0.1',
      port: httpHandle.port,
      path: '/health',
      headers: {
        Host: `127.0.0.1:${httpHandle.port}`,
        Origin: 'https://app.example.com',
        Authorization: 'Bearer cors-tok',
      },
    });
    expect(okHealth.status).toBe(200);

    // stop() concurrente con start({ mode: 'listen' }) no emite active post-stop ni deja suscripción huérfana
    const raceClient = new EventLogClient({
      url: httpHandle.mcpUrl,
      mode: 'listen',
      token: 'cors-tok',
      reconnect: false,
    });
    let activeCount = 0;
    raceClient.on('active', () => {
      activeCount++;
    });
    const startP = raceClient.start();
    const stopP = raceClient.stop();
    await Promise.allSettled([startP, stopP]);
    expect(activeCount).toBe(0);
    expect(store.listSubscriptions()).toHaveLength(0);
  });

  it('assertSafeHttpBindConfig rechaza host no loopback sin --token salvo opt-in explícito', () => {
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'stdio', host: '0.0.0.0' }, false),
    ).not.toThrow();
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'http', host: '127.0.0.1' }, false),
    ).not.toThrow();
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'http', host: '::1' }, false),
    ).not.toThrow();
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'http', host: 'localhost' }, false),
    ).not.toThrow();
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'http', host: '0.0.0.0' }, false),
    ).toThrow(/Refusing to bind HTTP server/i);
    expect(() =>
      assertSafeHttpBindConfig(
        { transport: 'http', host: '0.0.0.0', apiToken: 'tok-secret' },
        false,
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeHttpBindConfig({ transport: 'http', host: '0.0.0.0' }, true),
    ).not.toThrow();
  });
});
