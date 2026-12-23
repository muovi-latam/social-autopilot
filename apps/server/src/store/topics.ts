import type { Kysely } from 'kysely';
import type { DecideTopicInput, ProposeTopicInput, Topic } from '@social-autopilot/core';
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

/** Proposes a topic for a week, linked to the signals it came from (same brand only). */
export async function proposeTopic(db: Kysely<Database>, input: ProposeTopicInput): Promise<Topic> {
  const data = proposeTopicSchema.parse(input);
  const signalIds = [...new Set(data.signalIds)];
  return db.transaction().execute(async (trx) => {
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
  });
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
