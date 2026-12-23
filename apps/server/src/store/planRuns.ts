import { sql } from 'kysely';
import type { Kysely, Selectable } from 'kysely';
import type { PlanRun, PlanRunAttempt, PlanRunStatus } from '@social-autopilot/core';
import { planRunSchema } from '@social-autopilot/core';
import type { Database, PlanRunsTable } from '../db/types.js';
import { notFound } from './errors.js';
import { iso, isoOrNull } from './rows.js';

/** Planner runs: what was asked, what happened, and why a run was refused or failed. */

type Db = Kysely<Database>;

export const toPlanRun = (row: Selectable<PlanRunsTable>): PlanRun =>
  planRunSchema.parse({
    id: row.id,
    brandId: row.brand_id,
    weekStart: row.week_start,
    status: row.status,
    trigger: row.trigger,
    force: row.force,
    promptVersion: row.prompt_version,
    model: row.model,
    reason: row.reason,
    attempts: row.attempts ?? [],
    topicsCreated: row.topics_created,
    topicsReplaced: row.topics_replaced,
    rejectedTopics: row.rejected_topics ?? [],
    startedAt: iso(row.started_at),
    finishedAt: isoOrNull(row.finished_at),
  });

export async function startPlanRun(
  db: Db,
  input: {
    brandId: string;
    weekStart: string;
    trigger: PlanRun['trigger'];
    force: boolean;
    promptVersion: string;
    model: string | null;
  },
): Promise<PlanRun> {
  const row = await db
    .insertInto('plan_runs')
    .values({
      brand_id: input.brandId,
      week_start: input.weekStart,
      trigger: input.trigger,
      force: input.force,
      prompt_version: input.promptVersion,
      model: input.model,
      reason: null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return toPlanRun(row);
}

export async function finishPlanRun(
  db: Db,
  runId: string,
  outcome: {
    status: Exclude<PlanRunStatus, 'running'>;
    reason?: string | null;
    attempts: PlanRunAttempt[];
    topicsCreated?: number;
    topicsReplaced?: number;
    rejectedTopics?: PlanRun['rejectedTopics'];
  },
): Promise<PlanRun> {
  const row = await db
    .updateTable('plan_runs')
    .set({
      status: outcome.status,
      reason: outcome.reason ?? null,
      attempts: JSON.stringify(outcome.attempts),
      topics_created: outcome.topicsCreated ?? 0,
      topics_replaced: outcome.topicsReplaced ?? 0,
      rejected_topics: JSON.stringify(outcome.rejectedTopics ?? []),
      // The database clock, like started_at, so the two never disagree.
      finished_at: sql<Date>`now()`,
    })
    .where('id', '=', runId)
    .returningAll()
    .executeTakeFirst();
  if (!row) throw notFound('plan run', runId);
  return toPlanRun(row);
}

/** A brand's plan runs for one week, newest first. */
export async function listPlanRuns(
  db: Db,
  brandId: string,
  weekStart: string,
  limit = 10,
): Promise<PlanRun[]> {
  const rows = await db
    .selectFrom('plan_runs')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('week_start', '=', weekStart)
    .orderBy('started_at', 'desc')
    .limit(limit)
    .execute();
  return rows.map(toPlanRun);
}
