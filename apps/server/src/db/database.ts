import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { ConstructorOptions } from 'pg-boss';
import type { LockRole } from './dataDir.js';
import { embeddedDatabaseDir, lockDataDirWaiting, resolveDataDir } from './dataDir.js';
import type { EmbeddedPostgres } from './pglite.js';
import { openEmbeddedPostgres } from './pglite.js';
import type { Database } from './types.js';

// Read `date` columns as `YYYY-MM-DD` strings. node-pg's default turns them into a Date at
// local midnight, which shifts the day in any time zone west of UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export function createDatabase(
  connectionString: string,
  options: { searchPath?: string; max?: number } = {},
): Kysely<Database> {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    ...(options.searchPath ? { options: `-c search_path=${options.searchPath}` } : {}),
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/** Kysely on an embedded Postgres (pglite.ts); destroying it closes the database. */
export function createEmbeddedDatabase(embedded: EmbeddedPostgres): Kysely<Database> {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool: embedded.pool }) });
}

export interface OpenedDatabase {
  db: Kysely<Database>;
  /** `postgres`: the server of DATABASE_URL. `embedded`: the data folder's embedded Postgres. */
  kind: 'postgres' | 'embedded';
  /** What it is, for the log (never the URL: it may carry a password). */
  description: string;
  /** pg-boss's constructor argument for the same database. */
  boss: ConstructorOptions;
  /** Closes the database (and gives the data folder back). */
  close(): Promise<void>;
}

/**
 * The app's database: the Postgres server of DATABASE_URL or, without it, the embedded Postgres
 * in the data folder (DATA_DIR), which this process then holds until `close()`.
 */
export async function openDatabase(
  config: {
    DATABASE_URL?: string | undefined;
    DATA_DIR?: string | undefined;
  },
  options: {
    /** Who takes the data folder (the lock file says it). */
    role?: LockRole;
    /** How long to wait while the assistant's MCP server holds the folder. */
    waitForMcpMs?: number;
  } = {},
): Promise<OpenedDatabase> {
  if (config.DATABASE_URL) {
    const db = createDatabase(config.DATABASE_URL);
    return {
      db,
      kind: 'postgres',
      description: 'Postgres (DATABASE_URL)',
      boss: { connectionString: config.DATABASE_URL },
      close: () => db.destroy(),
    };
  }
  const dataDir = resolveDataDir(config.DATA_DIR);
  const release = await lockDataDirWaiting(
    dataDir,
    options.role ?? 'app',
    options.waitForMcpMs ?? 0,
  );
  try {
    const embedded = await openEmbeddedPostgres(embeddedDatabaseDir(dataDir));
    const db = createEmbeddedDatabase(embedded);
    return {
      db,
      kind: 'embedded',
      description: `embedded Postgres in ${dataDir}`,
      boss: { db: embedded },
      close: async () => {
        try {
          await db.destroy();
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
