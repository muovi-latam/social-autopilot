import { defineConfig } from 'vitest/config';

// Resolve @social-autopilot/core to its TypeScript source, so tests need no build step.
// `import`/`require` are left to the resolver: listing `import` here makes CommonJS
// dependencies such as pg load the ESM build of their own dependencies, which breaks them.
const conditions = ['source', 'node', 'default'];

if (!process.env.TEST_DATABASE_URL) {
  console.warn(
    '\n⚠ TEST_DATABASE_URL is not set: the database tests are SKIPPED.\n' +
      '  Point it at a throwaway Postgres 16, e.g. postgres://postgres:pg@localhost:5433/postgres\n',
  );
}

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: { include: ['src/**/*.test.ts'], globalSetup: ['src/__tests__/globalSetup.ts'] },
});
