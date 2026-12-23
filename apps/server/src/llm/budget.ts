import type { Kysely } from 'kysely';
import type { Budget } from '@social-autopilot/llm';
import type { BudgetPolicy } from '../config.js';
import type { Database } from '../db/types.js';
import { recordCost, releaseReservation, reserveBudget } from '../store/index.js';

/**
 * The llm package's Budget for one brand, backed by the cost log (store/costs.ts): `reserve`
 * holds the estimate against the brand's weekly cap (refusing when AI or the step is off, or
 * when the cap would be passed), `settle` records the real cost and closes the reservation,
 * and `release` gives it back when the call failed before costing anything.
 */
export function createStoreBudget(
  db: Kysely<Database>,
  policy: BudgetPolicy,
  brandId: string,
  options: { now?: () => Date } = {},
): Budget {
  const now = options.now ?? (() => new Date());
  return {
    async reserve({ step, estimateUsd }) {
      const result = await reserveBudget(db, policy, { brandId, step, estimateUsd, at: now() });
      return result.ok
        ? { ok: true, reservationId: result.reservationId }
        : { ok: false, reason: result.reason, message: result.message };
    },
    async settle(reservation, cost) {
      await recordCost(db, {
        brandId,
        step: cost.step,
        provider: cost.provider,
        model: cost.model,
        units: cost.units,
        unit: cost.unit,
        usd: cost.usd,
        reservationId: reservation.reservationId,
      });
    },
    async release(reservation) {
      await releaseReservation(db, reservation.reservationId);
    },
  };
}
