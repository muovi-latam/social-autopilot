import type { Kysely } from 'kysely';
import type { NewSignal, Signal } from '@social-autopilot/core';
import { newSignalSchema, weekBounds } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { toSignal } from './rows.js';

/**
 * Stores a signal. With an `externalKey`, collecting the same item again (same brand and
 * source) returns the stored signal and `created: false` instead of a duplicate.
 */
export async function insertSignal(
  db: Kysely<Database>,
  input: NewSignal,
): Promise<{ signal: Signal; created: boolean }> {
  const data = newSignalSchema.parse(input);
  const externalKey = data.externalKey ?? null;
  const inserted = await db
    .insertInto('signals')
    .values({
      brand_id: data.brandId,
      source: data.source,
      external_key: externalKey,
      summary: data.summary,
      source_url: data.sourceUrl ?? null,
      payload: JSON.stringify(data.payload),
      observed_at: data.observedAt,
    })
    .onConflict((oc) => oc.columns(['brand_id', 'source', 'external_key']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (inserted) return { signal: toSignal(inserted), created: true };

  // Only a keyed signal can conflict.
  const existing = await db
    .selectFrom('signals')
    .selectAll()
    .where('brand_id', '=', data.brandId)
    .where('source', '=', data.source)
    .where('external_key', '=', externalKey as string)
    .executeTakeFirstOrThrow();
  return { signal: toSignal(existing), created: false };
}

/** A brand's signals observed in the week starting `weekStart`, newest first. */
export async function listSignals(
  db: Kysely<Database>,
  brandId: string,
  weekStart: string,
): Promise<Signal[]> {
  const { start, end } = weekBounds(weekStart);
  const rows = await db
    .selectFrom('signals')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('observed_at', '>=', start)
    .where('observed_at', '<', end)
    .orderBy('observed_at', 'desc')
    .execute();
  return rows.map(toSignal);
}
