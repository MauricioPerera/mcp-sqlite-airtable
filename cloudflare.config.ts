import { defineConfig, defineWorker, bindings, exports } from '@cloudflare/config';

const workerName=process.env.AGENTBASE_SETUP_WORKER_NAME??'mcp-sqlite-airtable';
if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName))throw new Error('Nombre de Worker inválido.');

export default defineConfig({
  worker: defineWorker({
    name: workerName,
    compatibilityDate: '2026-08-04',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: './src/worker.ts',
    env: {
      AIRTABLE_MCP: bindings.durableObject({
        worker: workerName,
        exportName: 'AirtableMcpAgent',
      }),
    },
    exports: {
      AirtableMcpAgent: exports.durableObject({ storage: 'sqlite' }),
    },
  }),
});
