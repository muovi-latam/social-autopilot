import { sql } from 'kysely';
import { expect, it } from 'vitest';
import type { BudgetPolicy } from '../../config.js';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import {
  budgetStatus,
  recordCost,
  releaseReservation,
  reserveBudget,
  weeklySpend,
} from '../index.js';
import { WEEK, brand } from './fixtures.js';

const getDb = useTestDatabase();

const policy: BudgetPolicy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };
const MID_WEEK = new Date('2026-01-07T12:00:00Z');

const cost = (brandId: string, usd: number, occurredAt = '2026-01-06T10:00:00Z') => ({
  brandId,
  step: 'draft' as const,
  provider: 'example-ai',
  model: 'example-model',
  units: 1200,
  unit: 'tokens',
  usd,
  occurredAt,
});

describeWithDb('cost log', () => {
  it('records each call with its cost and sums a week, Monday to Monday UTC', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const entry = await recordCost(db, cost(brandId, 0.25));
    expect(entry).toMatchObject({ step: 'draft', provider: 'example-ai', units: 1200, usd: 0.25 });

    await recordCost(db, cost(brandId, 0.1, '2026-01-05T00:00:00Z'));
    await recordCost(db, cost(brandId, 9, '2026-01-04T23:59:59Z')); // previous week
    await recordCost(db, cost(brandId, 9, '2026-01-12T00:00:00Z')); // next week
    expect(await weeklySpend(db, brandId, WEEK)).toBe(0.35);
  });

  it('keeps brands apart', async () => {
    const db = getDb();
    const { id: a } = await brand(db);
    const { id: b } = await brand(db);
    await recordCost(db, cost(a, 1));
    expect(await weeklySpend(db, b, WEEK)).toBe(0);
  });
});

describeWithDb('weekly budget', () => {
  it('reserves within the cap and refuses past it', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    await recordCost(db, cost(brandId, 3));

    const ok = await reserveBudget(db, policy, {
      brandId,
      step: 'plan',
      estimateUsd: 1.5,
      at: MID_WEEK,
    });
    expect(ok).toMatchObject({ ok: true, weekStart: WEEK, remainingUsd: 0.5 });

    const refused = await reserveBudget(db, policy, {
      brandId,
      step: 'plan',
      estimateUsd: 0.51,
      at: MID_WEEK,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'over_budget' });

    // Exactly up to the cap is allowed.
    const exact = await reserveBudget(db, policy, {
      brandId,
      step: 'plan',
      estimateUsd: 0.5,
      at: MID_WEEK,
    });
    expect(exact.ok).toBe(true);
  });

  it('settles a reservation with the real cost, and a released one frees its money', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const r1 = await reserveBudget(db, policy, {
      brandId,
      step: 'draft',
      estimateUsd: 2,
      at: MID_WEEK,
    });
    const r2 = await reserveBudget(db, policy, {
      brandId,
      step: 'draft',
      estimateUsd: 2,
      at: MID_WEEK,
    });
    if (!r1.ok || !r2.ok) throw new Error('expected both reservations to pass');

    let status = await budgetStatus(db, policy, brandId, MID_WEEK);
    expect(status).toMatchObject({ spentUsd: 0, reservedUsd: 4, remainingUsd: 1 });

    await recordCost(db, {
      ...cost(brandId, 0.75, MID_WEEK.toISOString()),
      reservationId: r1.reservationId,
    });
    await releaseReservation(db, r2.reservationId);
    status = await budgetStatus(db, policy, brandId, MID_WEEK);
    expect(status).toMatchObject({ spentUsd: 0.75, reservedUsd: 0, remainingUsd: 4.25 });

    await expect(
      recordCost(db, { ...cost(brandId, 0.1), reservationId: r1.reservationId }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(releaseReservation(db, r2.reservationId)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('does not count expired reservations', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const r = await reserveBudget(db, policy, {
      brandId,
      step: 'render',
      estimateUsd: 5,
      at: MID_WEEK,
    });
    if (!r.ok) throw new Error('expected the reservation to pass');
    await db
      .updateTable('budget_reservations')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('id', '=', r.reservationId)
      .execute();
    expect((await budgetStatus(db, policy, brandId, MID_WEEK)).reservedUsd).toBe(0);
  });

  it('refuses everything when AI is off, and a switched-off step', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const off = await reserveBudget(
      db,
      { ...policy, aiEnabled: false },
      {
        brandId,
        step: 'plan',
        estimateUsd: 0.01,
      },
    );
    expect(off).toMatchObject({ ok: false, reason: 'ai_disabled' });

    const stepOff = { ...policy, disabledSteps: ['plan' as const, 'draft' as const] };
    expect(
      await reserveBudget(db, stepOff, { brandId, step: 'draft', estimateUsd: 0.01 }),
    ).toMatchObject({
      ok: false,
      reason: 'step_disabled',
    });
    expect(
      (await reserveBudget(db, stepOff, { brandId, step: 'check', estimateUsd: 0.01 })).ok,
    ).toBe(true);
  });

  it('lets exactly one of two concurrent reservations through when together they pass the cap', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    // Open two pool connections first, so both calls run at the same time instead of the
    // second waiting for a new connection while the first finishes.
    await Promise.all([1, 2].map(() => sql`select pg_sleep(0.05)`.execute(db)));
    const reserve = () =>
      reserveBudget(db, policy, { brandId, step: 'render', estimateUsd: 3, at: MID_WEEK });
    const results = await Promise.all([reserve(), reserve()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === 'over_budget')).toHaveLength(1);
    expect((await budgetStatus(db, policy, brandId, MID_WEEK)).reservedUsd).toBe(3);
  });

  it('never lets many concurrent reservations pass the cap', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        reserveBudget(db, policy, { brandId, step: 'draft', estimateUsd: 1, at: MID_WEEK }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect((await budgetStatus(db, policy, brandId, MID_WEEK)).remainingUsd).toBe(0);
  });
});
