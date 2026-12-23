import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { BudgetStatus, CostEntry, CostStep, RecordCostInput } from '@social-autopilot/core';
import { costStepSchema, recordCostSchema, weekBounds, weekStartOf } from '@social-autopilot/core';
import type { BudgetPolicy } from '../config.js';
import type { Database } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { toCostEntry } from './rows.js';

/**
 * The cost log and the weekly budget (docs/design.md §5).
 *
 * Before a paid call, a step reserves its estimate with `reserveBudget`; after it, the step
 * records what it really cost with `recordCost`, passing the reservation id. A reservation
 * counts against the week's cap until it is settled, released or expires, so two calls made
 * at the same time cannot both spend the last of the budget. Amounts are US dollars; the
 * week is Monday 00:00 UTC to the next Monday.
 */

type Db = Kysely<Database>;

/** Dollars to whole micro-dollars, so comparisons against the cap are exact. */
const micros = (usd: number | string) => Math.round(Number(usd) * 1_000_000);
const dollars = (micro: number) => micro / 1_000_000;

export async function recordCost(db: Db, input: RecordCostInput): Promise<CostEntry> {
  const data = recordCostSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    // The reservation first, locked: what the call was for (its post and version) is recorded
    // on it, and a reservation is settled once, even by two processes at the same time.
    const reservation = data.reservationId
      ? await trx
          .selectFrom('budget_reservations')
          .select(['id', 'brand_id', 'settled_at', 'released_at', 'post_id', 'post_version_id'])
          .where('id', '=', data.reservationId)
          .forUpdate()
          .executeTakeFirst()
      : undefined;
    if (data.reservationId) {
      if (!reservation) throw notFound('budget reservation', data.reservationId);
      if (reservation.brand_id !== data.brandId) {
        throw new StoreError('invalid', 'the reservation belongs to another brand');
      }
      if (reservation.settled_at || reservation.released_at) {
        throw new StoreError('conflict', `reservation ${reservation.id} is already closed`);
      }
    }
    const entry = await trx
      .insertInto('cost_entries')
      .values({
        brand_id: data.brandId,
        step: data.step,
        provider: data.provider,
        model: data.model ?? null,
        units: data.units,
        unit: data.unit,
        cost: data.usd,
        currency: 'USD',
        post_id: data.postId ?? reservation?.post_id ?? null,
        post_version_id: data.postVersionId ?? reservation?.post_version_id ?? null,
        topic_id: data.topicId ?? null,
        ...(data.occurredAt ? { created_at: data.occurredAt } : {}),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (reservation) {
      await trx
        .updateTable('budget_reservations')
        .set({ settled_at: new Date(), cost_entry_id: entry.id })
        .where('id', '=', reservation.id)
        .execute();
    }
    return toCostEntry(entry);
  });
}

/** What a brand spent (recorded costs, USD) in the week starting `weekStart`. */
export async function weeklySpend(db: Db, brandId: string, weekStart: string): Promise<number> {
  return dollars(await spentMicros(db, brandId, weekStart));
}

async function spentMicros(db: Db, brandId: string, weekStart: string): Promise<number> {
  const { start, end } = weekBounds(weekStart);
  const row = await db
    .selectFrom('cost_entries')
    .select(sql<string>`coalesce(sum(cost), 0)`.as('total'))
    .where('brand_id', '=', brandId)
    .where('currency', '=', 'USD')
    .where('created_at', '>=', start)
    .where('created_at', '<', end)
    .executeTakeFirstOrThrow();
  return micros(row.total);
}

async function reservedMicros(db: Db, brandId: string, weekStart: string): Promise<number> {
  const row = await db
    .selectFrom('budget_reservations')
    .select(sql<string>`coalesce(sum(estimate_usd), 0)`.as('total'))
    .where('brand_id', '=', brandId)
    .where('week_start', '=', weekStart)
    .where('settled_at', 'is', null)
    .where('released_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirstOrThrow();
  return micros(row.total);
}

export type ReservationResult =
  | { ok: true; reservationId: string; weekStart: string; remainingUsd: number }
  | {
      ok: false;
      reason: 'ai_disabled' | 'step_disabled' | 'over_budget';
      message: string;
      weekStart: string;
    };

/**
 * Holds `estimateUsd` of this week's budget for one paid call, or refuses: when AI is off,
 * when the step is switched off, or when spent + reserved + estimate would pass the cap.
 * Reservations for the same brand and week are serialised by an advisory lock, so concurrent
 * calls cannot both pass on the same remaining money.
 */
export async function reserveBudget(
  db: Db,
  policy: BudgetPolicy,
  input: {
    brandId: string;
    step: CostStep;
    estimateUsd: number;
    at?: Date;
    /** What the call is for; recorded on the cost entry when the reservation is settled. */
    postId?: string | null;
    postVersionId?: string | null;
  },
): Promise<ReservationResult> {
  const step = costStepSchema.parse(input.step);
  if (!Number.isFinite(input.estimateUsd) || input.estimateUsd < 0) {
    throw new StoreError('invalid', 'estimateUsd must be a non-negative number');
  }
  const weekStart = weekStartOf(input.at ?? new Date());
  if (!policy.aiEnabled) {
    return { ok: false, reason: 'ai_disabled', message: 'AI_ENABLED is off', weekStart };
  }
  if (policy.disabledSteps.includes(step)) {
    return {
      ok: false,
      reason: 'step_disabled',
      message: `step "${step}" is switched off (AI_DISABLED_STEPS)`,
      weekStart,
    };
  }
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`budget:${input.brandId}:${weekStart}`}, 0))`.execute(
      trx,
    );
    // Read after the lock: in read committed, each statement sees what earlier holders committed.
    const spent = await spentMicros(trx, input.brandId, weekStart);
    const reserved = await reservedMicros(trx, input.brandId, weekStart);
    const cap = micros(policy.weeklyCapUsd);
    const estimate = micros(input.estimateUsd);
    if (spent + reserved + estimate > cap) {
      return {
        ok: false as const,
        reason: 'over_budget' as const,
        message: `spent ${dollars(spent)} + reserved ${dollars(reserved)} + estimate ${dollars(estimate)} USD would pass the weekly cap of ${dollars(cap)} USD`,
        weekStart,
      };
    }
    const reservation = await trx
      .insertInto('budget_reservations')
      .values({
        brand_id: input.brandId,
        week_start: weekStart,
        step,
        estimate_usd: input.estimateUsd,
        post_id: input.postId ?? null,
        post_version_id: input.postVersionId ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      ok: true as const,
      reservationId: reservation.id,
      weekStart,
      remainingUsd: dollars(cap - spent - reserved - estimate),
    };
  });
}

/** Gives back a reservation whose call did not happen (failed before any cost). */
export async function releaseReservation(db: Db, reservationId: string): Promise<void> {
  const result = await db
    .updateTable('budget_reservations')
    .set({ released_at: new Date() })
    .where('id', '=', reservationId)
    .where('settled_at', 'is', null)
    .where('released_at', 'is', null)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    throw new StoreError('conflict', `reservation ${reservationId} is unknown or already closed`);
  }
}

export async function budgetStatus(
  db: Db,
  policy: BudgetPolicy,
  brandId: string,
  at: Date = new Date(),
): Promise<BudgetStatus> {
  const weekStart = weekStartOf(at);
  const spent = await spentMicros(db, brandId, weekStart);
  const reserved = await reservedMicros(db, brandId, weekStart);
  const cap = micros(policy.weeklyCapUsd);
  return {
    brandId,
    weekStart,
    enabled: policy.aiEnabled,
    disabledSteps: policy.disabledSteps,
    capUsd: dollars(cap),
    spentUsd: dollars(spent),
    reservedUsd: dollars(reserved),
    remainingUsd: dollars(Math.max(0, cap - spent - reserved)),
  };
}

/** Whether a reservation was already settled (its cost recorded). */
export async function reservationSettled(db: Db, reservationId: string): Promise<boolean> {
  const row = await db
    .selectFrom('budget_reservations')
    .select('settled_at')
    .where('id', '=', reservationId)
    .executeTakeFirst();
  return !!row?.settled_at;
}

/** What rendering cost per version (USD), for the given versions. */
export async function renderCostByVersion(
  db: Db,
  versionIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (versionIds.length === 0) return out;
  const rows = await db
    .selectFrom('cost_entries')
    .select(['post_version_id', sql<string>`sum(cost)`.as('total')])
    .where('post_version_id', 'in', [...new Set(versionIds)])
    .where('step', '=', 'render')
    .where('currency', '=', 'USD')
    .groupBy('post_version_id')
    .execute();
  for (const row of rows) {
    if (row.post_version_id) out.set(row.post_version_id, dollars(micros(row.total)));
  }
  return out;
}
