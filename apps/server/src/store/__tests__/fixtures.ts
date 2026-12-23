import type { Kysely } from 'kysely';
import type { Database } from '../../db/types.js';
import { createBrand, decideTopic, insertSignal, proposeTopic } from '../index.js';

/** Fictional data only: the repository is public. */
export const WEEK = '2026-01-05'; // a Monday

let counter = 0;

export async function brand(db: Kysely<Database>) {
  counter += 1;
  return createBrand(db, { slug: `acme-plumbing-${counter}`, name: 'Acme Plumbing' });
}

export async function approvedTopic(db: Kysely<Database>, brandId: string) {
  const { signal } = await insertSignal(db, {
    brandId,
    source: 'manual',
    summary: 'Cold snap expected next week',
    observedAt: '2026-01-05T10:00:00Z',
  });
  const topic = await proposeTopic(db, {
    brandId,
    weekStart: WEEK,
    title: 'Keep pipes from freezing',
    format: 'carousel',
    signalIds: [signal.id],
  });
  return decideTopic(db, { topicId: topic.id, decision: 'approved', decidedBy: 'ana@example.com' });
}
