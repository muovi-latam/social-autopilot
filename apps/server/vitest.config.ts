import { defineConfig } from 'vitest/config';

// Resolve @social-autopilot/core to its TypeScript source, so tests need no build step.
const conditions = ['source', 'import', 'node', 'default'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: { include: ['src/**/*.test.ts'] },
});
