import { defineConfig } from 'vitest/config';

// Workspace packages resolve to their TypeScript source, so the tests run before any build.
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: { include: ['src/**/*.test.ts'], testTimeout: 120_000 },
});
