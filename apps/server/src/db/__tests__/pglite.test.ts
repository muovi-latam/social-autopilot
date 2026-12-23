import { sql } from 'kysely';
import { PgBoss } from 'pg-boss';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmbeddedDatabase } from '../database.js';
import type { EmbeddedPostgres } from '../pglite.js';
import { openEmbeddedPostgres } from '../pglite.js';

/** The embedded Postgres adapter (pglite.ts), in memory: what Kysely and pg-boss rely on. */

let opened: EmbeddedPostgres[] = [];
const open = async () => {
  const embedded = await openEmbeddedPostgres(undefined, { warn: () => undefined });
  opened.push(embedded);
  return embedded;
};
afterEach(async () => {
  await Promise.all(opened.map((e) => e.close()));
  opened = [];
});

describe('embedded Postgres', () => {
  it('returns the rows of every statement of a multi-statement text (pg-boss)', async () => {
    const embedded = await open();
    const { rows } = await embedded.executeSql(
      'create table t (n int); insert into t values (1), (2) returning n; select 3 as n',
    );
    expect(rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect((await embedded.executeSql('select $1::int + 1 as n', [41])).rows).toEqual([{ n: 42 }]);
  });

  it('leaves no transaction open when a multi-statement text fails', async () => {
    const embedded = await open();
    await embedded.executeSql('create table t (n int primary key)');
    await expect(
      embedded.executeSql('begin; insert into t values (1); insert into t values (1); commit'),
    ).rejects.toMatchObject({ code: '23505' });
    // The next text runs in a fresh transaction, and the failed one left nothing.
    expect((await embedded.executeSql('select count(*)::int as n from t')).rows).toEqual([
      { n: 0 },
    ]);
  });

  it('reads values as node-pg does: int8, numeric and date as strings, timestamptz as a Date', async () => {
    const db = createEmbeddedDatabase(await open());
    const { rows } = await sql<{ big: unknown; num: unknown; day: unknown; at: unknown }>`
      select 9007199254740993::int8 as big, 1.10::numeric as num, date '2026-01-05' as day,
             timestamptz '2026-01-05 12:00:00+00' as at
    `.execute(db);
    expect(rows[0]).toEqual({
      big: '9007199254740993',
      num: '1.10',
      day: '2026-01-05',
      at: new Date('2026-01-05T12:00:00Z'),
    });
  });

  it('reports affected rows and keeps a database error code', async () => {
    const db = createEmbeddedDatabase(await open());
    await sql`create table t (n int primary key)`.execute(db);
    await sql`insert into t values (1), (2), (3)`.execute(db);
    const updated = await sql`with x as (select 1) update t set n = n + 10 where n > 1`.execute(db);
    expect(updated.numAffectedRows).toBe(2n);
    await expect(sql`insert into t values (1)`.execute(db)).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('refuses to commit a transaction an error aborted, as Postgres does', async () => {
    const db = createEmbeddedDatabase(await open());
    await sql`create table t (n int primary key)`.execute(db);
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`insert into t values (1)`.execute(trx);
        // An error the callback swallows still aborts the transaction.
        await sql`insert into t values (1)`.execute(trx).catch(() => undefined);
      }),
    ).rejects.toThrow();
    const { rows } = await sql<{ n: number }>`select count(*)::int as n from t`.execute(db);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it('runs one caller at a time: a transaction is never interleaved with other queries', async () => {
    const embedded = await open();
    const db = createEmbeddedDatabase(embedded);
    await sql`create table t (n int)`.execute(db);
    const order: string[] = [];
    let inside!: () => void;
    const entered = new Promise<void>((resolve) => (inside = resolve));
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const transaction = db.transaction().execute(async (trx) => {
      await sql`insert into t values (1)`.execute(trx);
      inside();
      await held;
      order.push('transaction');
    });
    await entered;
    const other = embedded.executeSql('select count(*)::int as n from t').then((r) => {
      order.push('other');
      return r.rows;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    finish();
    await transaction;
    // The other query ran after the commit, so it sees the row.
    expect(await other).toEqual([{ n: 1 }]);
    expect(order).toEqual(['transaction', 'other']);
  });

  it('runs pg-boss: a queue, a cron schedule in a time zone and a job worked', async () => {
    const embedded = await open();
    const boss = new PgBoss({ db: embedded });
    const errors: unknown[] = [];
    boss.on('error', (error) => errors.push(error));
    await boss.start();
    try {
      await boss.createQueue('test-queue');
      await boss.schedule('test-queue', '0 9 * * 4', null, { tz: 'America/New_York' });
      expect(await boss.getSchedules()).toMatchObject([
        { name: 'test-queue', cron: '0 9 * * 4', timezone: 'America/New_York' },
      ]);
      const worked = new Promise<unknown>((resolve) => {
        void boss.work<{ n: number }>(
          'test-queue',
          { pollingIntervalSeconds: 0.5 },
          async (jobs) => {
            resolve(jobs.map((j) => j.data));
          },
        );
      });
      await boss.send('test-queue', { n: 1 });
      expect(await worked).toEqual([{ n: 1 }]);
      expect(errors).toEqual([]);
    } finally {
      await boss.stop({ graceful: false });
    }
  }, 30_000);
});
