import { defineConfig } from 'vitest/config';

// Resolve @social-autopilot/core to its TypeScript source, so tests need no build step.
// `import`/`require` are left to the resolver: listing `import` here makes CommonJS
// dependencies such as pg load the ESM build of their own dependencies, which breaks them.
const conditions = ['source', 'node', 'default'];

const backend =
  process.env.TEST_DB_BACKEND || (process.env.TEST_DATABASE_URL ? 'postgres' : 'pglite');
console.info(
  `\nDatabase tests: ${backend === 'postgres' ? 'Postgres (TEST_DATABASE_URL)' : 'embedded Postgres (PGlite, in memory)'}.` +
    ' TEST_DB_BACKEND=postgres|pglite picks one.\n',
);

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
  test: { include: ['src/**/*.test.ts'], globalSetup: ['src/__tests__/globalSetup.ts'] },
});
