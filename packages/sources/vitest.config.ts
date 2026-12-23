import { defineConfig } from 'vitest/config';

// Resolve @social-autopilot/core to its TypeScript source, so tests need no build step
// (same conditions as apps/server).
const conditions = ['source', 'node', 'default'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: { include: ['src/**/*.test.ts'] },
});
