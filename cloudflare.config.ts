import { defineConfig, defineWorker, bindings, exports } from '@cloudflare/config';

export default defineConfig({
  worker: defineWorker({
    name: 'mcp-sqlite-airtable',
    compatibilityDate: '2026-08-04',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: './src/worker.ts',
    env: {
      AIRTABLE_MCP: bindings.durableObject({
        worker: 'mcp-sqlite-airtable',
        exportName: 'AirtableMcpAgent',
      }),
    },
    exports: {
      AirtableMcpAgent: exports.durableObject({ storage: 'sqlite' }),
    },
  }),
});
