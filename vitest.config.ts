import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = resolve(fileURLToPath(new URL('.', import.meta.url)));

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': resolve(rootDir, 'tests/mocks/cloudflareWorkers.ts'),
      'cloudflare:email': resolve(rootDir, 'tests/mocks/cloudflareEmail.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
    server: {
      deps: {
        inline: ['agents'],
      },
    },
  },
});
