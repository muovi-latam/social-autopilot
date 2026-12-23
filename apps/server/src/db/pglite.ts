import { PGlite } from '@electric-sql/pglite';
import type { Results } from '@electric-sql/pglite';
import type { PostgresPool, PostgresPoolClient, PostgresQueryResult } from 'kysely';

/**
 * An embedded Postgres (PGlite: Postgres compiled to WebAssembly, in this process) behind the
 * two interfaces the app uses: a `pg.Pool`-shaped pool for Kysely's PostgresDialect, and
 * `executeSql` for pg-boss's `db` option. The SQL, the migrations and every database rule are
 * the same as on a Postgres server.
 *
 * PGlite has one session. So one "connection" is lent at a time: a caller holds it from
 * `connect()` to `release()` (a whole transaction, for Kysely), and every other query waits its
 * turn. Code must therefore never wait for a second query while it holds the connection: a
 * transaction whose callback queries through the outer `db` waits forever. (On a Postgres server
 * that pattern holds a lock across the wait instead; neither is wanted.)
 *
 * Values are read as node-pg reads them: `int8` and `numeric` as strings, `date` as
 * `YYYY-MM-DD` (see database.ts), `timestamptz` as a Date, json as parsed values.
 */

const AS_TEXT = (value: string) => value;
const PARSERS = { 20: AS_TEXT, 1700: AS_TEXT, 1082: AS_TEXT };

/** After this long waiting for the connection, a warning says what usually causes it. */
const SLOW_WAIT_MS = 30_000;

export interface EmbeddedPostgres {
  pg: PGlite;
  /** For Kysely: `new PostgresDialect({ pool })`. */
  pool: PostgresPool;
  /**
   * For pg-boss (`new PgBoss({ db })`): runs one SQL text on its own turn, every statement of it
   * when it has no parameters, and returns the rows of every statement, as node-pg does for a
   * multi-statement query. A failed text leaves no transaction open.
   */
  executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  close(): Promise<void>;
}

/** Opens the data folder (created on first use), or an in-memory database without one. */
export async function openEmbeddedPostgres(
  dataDir?: string,
  options: { warn?: (message: string) => void } = {},
): Promise<EmbeddedPostgres> {
  const pg = await PGlite.create(dataDir, { parsers: PARSERS });
  const warn = options.warn ?? ((message: string) => console.warn(message));

  // A FIFO lock: each waiter chains on the previous holder's release.
  let tail: Promise<void> = Promise.resolve();
  async function acquire(): Promise<() => void> {
    let release!: () => void;
    const previous = tail;
    tail = new Promise<void>((resolve) => (release = resolve));
    const slow = setTimeout(
      () =>
        warn(
          `embedded Postgres: waited ${SLOW_WAIT_MS / 1000} s for the database. A query is probably ` +
            'waiting for a second connection while a transaction holds the only one.',
        ),
      SLOW_WAIT_MS,
    );
    slow.unref();
    await previous;
    clearTimeout(slow);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  /** Every statement's results; several statements only without parameters (simple protocol). */
  const run = (text: string, values: readonly unknown[]): Promise<Results[]> =>
    values.length > 0
      ? pg.query(text, [...values]).then((r): Results[] => [r as Results])
      : pg.exec(text);

  /** Ends a transaction a failed text left open; harmless (a warning) when there is none. */
  const rollbackQuietly = () =>
    pg.exec('rollback').then(
      () => undefined,
      () => undefined,
    );

  const pool: PostgresPool = {
    options: {},
    async connect(): Promise<PostgresPoolClient> {
      const release = await acquire();
      // Inside a transaction Kysely began, a failure is Kysely's to roll back.
      let inTransaction = false;
      return {
        async query<R>(sql: string, parameters: readonly unknown[]) {
          const command = /^\s*(\w+)/.exec(sql)?.[1]?.toLowerCase();
          if (command === 'begin' || command === 'start') inTransaction = true;
          let results: Results[];
          try {
            results = await run(sql, parameters);
          } catch (error) {
            if (!inTransaction) await rollbackQuietly();
            throw error;
          }
          if (command === 'commit' || command === 'rollback') inTransaction = false;
          // node-pg answers a multi-statement text with one result per statement; Kysely reads
          // the last one's rows. COMMIT of a failed transaction reports ROLLBACK, as on a server.
          const last = results.at(-1);
          return {
            command: (last?.command ?? '') as PostgresQueryResult<R>['command'],
            rowCount: last?.rowCount ?? last?.affectedRows ?? 0,
            rows: (last?.rows ?? []) as R[],
          };
        },
        release: () => release(),
      } as PostgresPoolClient;
    },
    async end() {
      await close();
    },
  };

  async function executeSql(text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> {
    const release = await acquire();
    try {
      const results = await run(text, values);
      return { rows: results.flatMap((r) => r.rows) };
    } catch (error) {
      await rollbackQuietly();
      throw error;
    } finally {
      release();
    }
  }

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      // Waits for the query in progress (and the ones queued before), then closes the files.
      const release = await acquire();
      try {
        if (!pg.closed) await pg.close();
      } finally {
        release();
      }
    })();
    return closing;
  }

  return { pg, pool, executeSql, close };
}
