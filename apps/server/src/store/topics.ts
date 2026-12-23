import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DecideTopicInput,
  PostFormat,
  ProposeTopicInput,
  Topic,
} from '@social-autopilot/core';
import { decideTopicSchema, proposeTopicSchema, weekStartSchema } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { toTopic } from './rows.js';

async function signalIdsByTopic(
  db: Kysely<Database>,
  topicIds: string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>(topicIds.map((id) => [id, []]));
  if (topicIds.length === 0) return map;
  const rows = await db
    .selectFrom('topic_signals')
    .select(['topic_id', 'signal_id'])
    .where('topic_id', 'in', topicIds)
    .orderBy('signal_id')
    .execute();
  for (const row of rows) map.get(row.topic_id)?.push(row.signal_id);
  return map;
}

export async function getTopic(db: Kysely<Database>, topicId: string): Promise<Topic | null> {
  const row = await db
    .selectFrom('topics')
    .selectAll()
    .where('id', '=', topicId)
    .executeTakeFirst();
  if (!row) return null;
  const signals = await signalIdsByTopic(db, [row.id]);
  return toTopic(row, signals.get(row.id) ?? []);
}

/** Inserts one validated topic and its signal links; the caller owns the transaction. */
async function insertTopic(
  trx: Transaction<Database>,
  data: z.output<typeof proposeTopicSchema>,
): Promise<Topic> {
  const signalIds = [...new Set(data.signalIds)];
  if (signalIds.length > 0) {
    const found = await trx
      .selectFrom('signals')
      .select('id')
      .where('id', 'in', signalIds)
      .where('brand_id', '=', data.brandId)
      .execute();
    if (found.length !== signalIds.length) {
      throw new StoreError('invalid', 'every signal must exist and belong to the same brand');
    }
  }
  const topic = await trx
    .insertInto('topics')
    .values({
      brand_id: data.brandId,
      week_start: data.weekStart,
      title: data.title,
      format: data.format,
      audience: data.audience ?? null,
      planned_for: data.plannedFor ?? null,
      payload: JSON.stringify(data.payload),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (signalIds.length > 0) {
    await trx
      .insertInto('topic_signals')
      .values(signalIds.map((signal_id) => ({ topic_id: topic.id, signal_id })))
      .execute();
  }
  return toTopic(topic, [...signalIds].sort());
}

/** Proposes a topic for a week, linked to the signals it came from (same brand only). */
export async function proposeTopic(db: Kysely<Database>, input: ProposeTopicInput): Promise<Topic> {
  const data = proposeTopicSchema.parse(input);
  return db.transaction().execute((trx) => insertTopic(trx, data));
}

/** Whether a brand's week has topics still waiting for a decision. */
export async function hasProposedTopics(
  db: Kysely<Database>,
  brandId: string,
  weekStart: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('topics')
    .select('id')
    .where('brand_id', '=', brandId)
    .where('week_start', '=', weekStartSchema.parse(weekStart))
    .where('status', '=', 'proposed')
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Stores a planner run's topics for one brand and week, all or nothing. When the week already
 * has proposed topics the write needs `force`, and then replaces only those: approved, rejected
 * and drafted topics are never touched. Runs for the same brand and week are serialised.
 */
export async function storePlannedTopics(
  db: Kysely<Database>,
  input: { brandId: string; weekStart: string; force: boolean; topics: ProposeTopicInput[] },
): Promise<{ topics: Topic[]; replaced: number }> {
  const weekStart = weekStartSchema.parse(input.weekStart);
  const topics = input.topics.map((topic) => proposeTopicSchema.parse(topic));
  for (const topic of topics) {
    if (topic.brandId !== input.brandId || topic.weekStart !== weekStart) {
      throw new StoreError('invalid', 'every topic must be for the same brand and week');
    }
  }
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`topics:${input.brandId}:${weekStart}`}, 0))`.execute(
      trx,
    );
    if (!input.force && (await hasProposedTopics(trx, input.brandId, weekStart))) {
      throw new StoreError(
        'conflict',
        `week ${weekStart} already has proposed topics; run again with force to replace them`,
      );
    }
    const deleted = await trx
      .deleteFrom('topics')
      .where('brand_id', '=', input.brandId)
      .where('week_start', '=', weekStart)
      .where('status', '=', 'proposed')
      .executeTakeFirst();
    const stored: Topic[] = [];
    for (const topic of topics) stored.push(await insertTopic(trx, topic));
    return { topics: stored, replaced: Number(deleted.numDeletedRows) };
  });
}

export interface TopicEdit {
  title?: string;
  format?: PostFormat;
  audience?: string | null;
  plannedFor?: string | null;
  /** Replaces the whole payload. */
  payload?: Record<string, unknown>;
}

/**
 * Edits a topic while it is still proposed. `prepare` sees the current topic inside the
 * transaction and returns the edit to apply, so checks that depend on it (the week's days,
 * the payload) cannot race with a decision.
 */
export async function editProposedTopic(
  db: Kysely<Database>,
  topicId: string,
  prepare: (current: Topic) => TopicEdit,
): Promise<Topic> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('topics')
      .selectAll()
      .where('id', '=', topicId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound('topic', topicId);
    if (row.status !== 'proposed') {
      throw new StoreError(
        'conflict',
        `topic ${topicId} was already decided (${row.status}); only proposed topics can be edited`,
      );
    }
    const signals = await signalIdsByTopic(trx, [row.id]);
    const edit = prepare(toTopic(row, signals.get(row.id) ?? []));
    await trx
      .updateTable('topics')
      .set({
        ...(edit.title !== undefined ? { title: edit.title } : {}),
        ...(edit.format !== undefined ? { format: edit.format } : {}),
        ...(edit.audience !== undefined ? { audience: edit.audience } : {}),
        ...(edit.plannedFor !== undefined ? { planned_for: edit.plannedFor } : {}),
        ...(edit.payload !== undefined ? { payload: JSON.stringify(edit.payload) } : {}),
        updated_at: new Date(),
      })
      .where('id', '=', topicId)
      .execute();
    const topic = await getTopic(trx, topicId);
    if (!topic) throw notFound('topic', topicId);
    return topic;
  });
}

/** A brand's topics for the weeks from `fromWeek` to `toWeek`, both included, oldest first. */
export async function listTopicsForWeeks(
  db: Kysely<Database>,
  brandId: string,
  fromWeek: string,
  toWeek: string,
): Promise<Topic[]> {
  const rows = await db
    .selectFrom('topics')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('week_start', '>=', weekStartSchema.parse(fromWeek))
    .where('week_start', '<=', weekStartSchema.parse(toWeek))
    .orderBy('week_start')
    .orderBy('planned_for', (ob) => ob.asc().nullsLast())
    .orderBy('created_at')
    .execute();
  const signals = await signalIdsByTopic(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toTopic(row, signals.get(row.id) ?? []));
}

/** A person keeps or drops a proposed topic. A decision is final. */
export async function decideTopic(db: Kysely<Database>, input: DecideTopicInput): Promise<Topic> {
  const data = decideTopicSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom('topics')
      .select(['id', 'status'])
      .where('id', '=', data.topicId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw notFound('topic', data.topicId);
    if (current.status !== 'proposed') {
      throw new StoreError(
        'conflict',
        `topic ${data.topicId} was already decided (${current.status})`,
      );
    }
    await trx
      .updateTable('topics')
      .set({
        status: data.decision,
        decided_by: data.decidedBy,
        decided_at: new Date(),
        decision_note: data.note ?? null,
        updated_at: new Date(),
      })
      .where('id', '=', data.topicId)
      .execute();
    const topic = await getTopic(trx, data.topicId);
    if (!topic) throw notFound('topic', data.topicId);
    return topic;
  });
}

/** A brand's topics for one week, in calendar order. */
export async function listTopics(
  db: Kysely<Database>,
  brandId: string,
  weekStart: string,
): Promise<Topic[]> {
  const week = weekStartSchema.parse(weekStart);
  const rows = await db
    .selectFrom('topics')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('week_start', '=', week)
    .orderBy('planned_for', (ob) => ob.asc().nullsLast())
    .orderBy('created_at')
    .execute();
  const signals = await signalIdsByTopic(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toTopic(row, signals.get(row.id) ?? []));
}
