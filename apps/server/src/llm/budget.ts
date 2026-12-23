import { AsyncLocalStorage } from 'node:async_hooks';
import type { Kysely } from 'kysely';
import type { Budget } from '@social-autopilot/llm';
import type { BudgetPolicy } from '../config.js';
import type { Database } from '../db/types.js';
import {
  StoreError,
  recordCost,
  releaseReservation,
  reservationSettled,
  reserveBudget,
} from '../store/index.js';

/** What a paid call is for: the cost entry is recorded against this post and version. */
export interface CostContext {
  postId?: string | null;
  postVersionId?: string | null;
}

const costContext = new AsyncLocalStorage<CostContext>();

/**
 * Runs `fn` with every reservation it makes tagged with the post and version. The models are
 * built once per process with one Budget, so the context travels with the async call instead
 * of through the adapters.
 */
export function withCostContext<T>(context: CostContext, fn: () => Promise<T>): Promise<T> {
  return costContext.run(context, fn);
}

/**
 * The llm package's Budget for one brand, backed by the cost log (store/costs.ts): `reserve`
 * holds the estimate against the brand's weekly cap (refusing when AI or the step is off, or
 * when the cap would be passed), `settle` records the real cost and closes the reservation,
 * and `release` gives it back when the call failed before costing anything.
 *
 * A reservation is settled once. A second `settle` of an already settled reservation is a
 * repeat (a video job polled again by a worker that restarted between the settle and marking
 * the job done): the cost was recorded the first time, so it does nothing.
 */
export function createStoreBudget(
  db: Kysely<Database>,
  policy: BudgetPolicy,
  brandId: string,
  options: { now?: () => Date; warn?: (message: string) => void } = {},
): Budget {
  const now = options.now ?? (() => new Date());
  return {
    async reserve({ step, estimateUsd }) {
      const context = costContext.getStore();
      const result = await reserveBudget(db, policy, {
        brandId,
        step,
        estimateUsd,
        at: now(),
        postId: context?.postId ?? null,
        postVersionId: context?.postVersionId ?? null,
      });
      return result.ok
        ? { ok: true, reservationId: result.reservationId }
        : { ok: false, reason: result.reason, message: result.message };
    },
    async settle(reservation, cost) {
      try {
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
      } catch (error) {
        if (
          error instanceof StoreError &&
          error.code === 'conflict' &&
          (await reservationSettled(db, reservation.reservationId))
        ) {
          options.warn?.(
            `reservation ${reservation.reservationId} was already settled; its cost is recorded once`,
          );
          return;
        }
        throw error;
      }
    },
    async release(reservation) {
      await releaseReservation(db, reservation.reservationId);
    },
  };
}
