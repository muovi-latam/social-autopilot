import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe } from 'vitest';
import { createDatabase } from '../../db/database.js';
import { migrateToLatest } from '../../db/migrator.js';
import type { Database } from '../../db/types.js';

/**
 * Database tests run against a real Postgres named by TEST_DATABASE_URL. Each test file gets
 * its own schema with every migration applied, and the tables are emptied before each test.
 * The schemas are dropped once all files have finished (see globalSetup.ts).
 * Without TEST_DATABASE_URL the tests are skipped, with a warning.
 */
const url = process.env.TEST_DATABASE_URL;

/**
 * `describe` when a test database is configured; otherwise the suite is skipped and its name
 * says why. (vitest.config.ts also prints a warning once per run.)
 */
export const describeWithDb = (name: string, fn: () => void) =>
  url ? describe(name, fn) : describe.skip(`${name} (skipped: TEST_DATABASE_URL is not set)`, fn);

const TABLES = [
  'manual_reminders',
  'manual_posting_events',
  'publications',
  'oauth_sessions',
  'platform_connections',
  'platform_credentials',
  'post_proposals',
  'version_model_reviews',
  'check_acknowledgements',
  'render_video_jobs',
  'renders',
  'render_sets',
  'media_usages',
  'media_items',
  'draft_runs',
  'team_notes',
  'source_runs',
  'plan_runs',
  'budget_reservations',
  'cost_entries',
  'approvals',
  'post_versions',
  'posts',
  'topic_signals',
  'topics',
  'signals',
  'brands',
];

/** Sets up a migrated schema for the calling test file; the returned getter is valid inside tests. */
export function useTestDatabase(): () => Kysely<Database> {
  let db: Kysely<Database> | undefined;
  const schema = `test_${randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    if (!url) return;
    const admin = createDatabase(url, { max: 1 });
    await sql`create schema ${sql.id(schema)}`.execute(admin);
    await admin.destroy();
    db = createDatabase(url, { searchPath: schema, max: 10 });
    const { error } = await migrateToLatest(db, { schema });
    if (error) throw error;
  });

  beforeEach(async () => {
    if (db) await sql`truncate ${sql.join(TABLES.map((t) => sql.id(t)))} cascade`.execute(db);
  });

  // The schema itself is dropped by globalSetup.ts after every file has finished: dropping it
  // here races with other files' migrations (see that file).
  afterAll(async () => {
    if (!db) return;
    await db.destroy();
  });

  return () => {
    if (!db) throw new Error('test database not initialised');
    return db;
  };
}

/**
 * Records a finished render of a version, as the render worker would: a version with a
 * template cannot be approved before it has one (migration 0007). `checks` are the render's
 * checks (an `error` one blocks approval).
 */
export async function markRendered(
  db: Kysely<Database>,
  postVersionId: string,
  options: { status?: 'done' | 'failed'; checks?: unknown[] } = {},
): Promise<void> {
  const version = await db
    .selectFrom('post_versions as v')
    .innerJoin('posts as p', 'p.id', 'v.post_id')
    .select(['v.post_id', 'p.brand_id'])
    .where('v.id', '=', postVersionId)
    .executeTakeFirstOrThrow();
  // The insert trigger of migration 0006 may have queued one already; finish it.
  await db.deleteFrom('render_sets').where('post_version_id', '=', postVersionId).execute();
  await db
    .insertInto('render_sets')
    .values({
      brand_id: version.brand_id,
      post_id: version.post_id,
      post_version_id: postVersionId,
      trigger: 'version',
      requested_by: null,
      status: options.status ?? 'done',
      reason: options.status === 'failed' ? 'test failure' : null,
      checks: JSON.stringify(options.checks ?? []),
      started_at: new Date(),
      finished_at: new Date(),
    })
    .execute();
}
