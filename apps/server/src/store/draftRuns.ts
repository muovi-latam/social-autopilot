import { sql } from 'kysely';
import type { Kysely, Selectable } from 'kysely';
import type { DraftRun, DraftRunPlatform, DraftRunStatus } from '@social-autopilot/core';
import { draftRunSchema, weekStartSchema } from '@social-autopilot/core';
import type { Database, DraftRunsTable } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { iso, isoOrNull } from './rows.js';

/** Drafting runs: what was drafted for which platform, and why a run was refused or failed. */

type Db = Kysely<Database>;

/** A run still `running` after this long was abandoned (the process stopped mid-run). */
const ABANDONED_AFTER_MINUTES = 15;

export const toDraftRun = (row: Selectable<DraftRunsTable>): DraftRun =>
  draftRunSchema.parse({
    id: row.id,
    brandId: row.brand_id,
    topicId: row.topic_id,
    postId: row.post_id,
    kind: row.kind,
    trigger: row.trigger,
    status: row.status,
    promptVersion: row.prompt_version,
    model: row.model,
    reason: row.reason,
    platforms: row.platforms ?? [],
    startedAt: iso(row.started_at),
    finishedAt: isoOrNull(row.finished_at),
  });

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';

/**
 * Starts a run for a topic. Only one run per topic runs at a time: a second one is refused
 * with a conflict. A run left `running` for longer than 15 minutes is closed as failed first.
 */
export async function startDraftRun(
  db: Db,
  input: {
    brandId: string;
    topicId: string;
    postId?: string | null;
    kind: DraftRun['kind'];
    trigger: DraftRun['trigger'];
    promptVersion: string;
    model: string | null;
  },
): Promise<DraftRun> {
  try {
    return await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('draft_runs')
        .set({
          status: 'failed',
          reason: 'abandoned: the run stopped before it finished',
          finished_at: sql<Date>`now()`,
        })
        .where('topic_id', '=', input.topicId)
        .where('status', '=', 'running')
        .where(
          'started_at',
          '<',
          sql<Date>`now() - make_interval(mins => ${ABANDONED_AFTER_MINUTES})`,
        )
        .execute();
      const row = await trx
        .insertInto('draft_runs')
        .values({
          brand_id: input.brandId,
          topic_id: input.topicId,
          post_id: input.postId ?? null,
          kind: input.kind,
          trigger: input.trigger,
          prompt_version: input.promptVersion,
          model: input.model,
          reason: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toDraftRun(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new StoreError(
        'conflict',
        `topic ${input.topicId} is being drafted right now; try again when that run finishes`,
      );
    }
    throw error;
  }
}

export async function finishDraftRun(
  db: Db,
  runId: string,
  outcome: {
    status: Exclude<DraftRunStatus, 'running'>;
    reason?: string | null;
    platforms: DraftRunPlatform[];
  },
): Promise<DraftRun> {
  const row = await db
    .updateTable('draft_runs')
    .set({
      status: outcome.status,
      reason: outcome.reason ?? null,
      platforms: JSON.stringify(outcome.platforms),
      finished_at: sql<Date>`now()`,
    })
    .where('id', '=', runId)
    .returningAll()
    .executeTakeFirst();
  if (!row) throw notFound('draft run', runId);
  return toDraftRun(row);
}

/** The latest run of each topic (draft or redraft), by topic id. */
export async function latestDraftRuns(
  db: Db,
  topicIds: readonly string[],
): Promise<Map<string, DraftRun>> {
  const map = new Map<string, DraftRun>();
  if (topicIds.length === 0) return map;
  const rows = await db
    .selectFrom('draft_runs')
    .selectAll()
    .where('topic_id', 'in', [...new Set(topicIds)])
    .orderBy('started_at', 'desc')
    .execute();
  for (const row of rows) {
    if (!map.has(row.topic_id)) map.set(row.topic_id, toDraftRun(row));
  }
  return map;
}

/**
 * Approved topics the worker should draft: approved (not yet drafted), in a week from
 * `fromWeek` on, and never tried. A topic whose run failed or was refused waits for a person
 * to ask again (`POST /topics/:id/draft`), so a refusal is not retried every minute.
 */
export async function listTopicsToDraft(
  db: Db,
  brandId: string,
  fromWeek: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom('topics')
    .select('id')
    .where('brand_id', '=', brandId)
    .where('status', '=', 'approved')
    .where('week_start', '>=', weekStartSchema.parse(fromWeek))
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('draft_runs')
            .select('draft_runs.id')
            .whereRef('draft_runs.topic_id', '=', 'topics.id'),
        ),
      ),
    )
    .orderBy('planned_for', (ob) => ob.asc().nullsLast())
    .orderBy('created_at')
    .execute();
  return rows.map((row) => row.id);
}
