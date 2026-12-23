import type { CostStep } from '@social-autopilot/core';
import type { ModelStep, Provider } from './types.js';

/**
 * Model steps are what a model is configured for; cost steps are what the budget and its kill
 * switches know (the fixed list in @social-autopilot/core). Images, video and voice all belong
 * to rendering a post, so they are reserved and recorded under `render`.
 */
export const COST_STEP: Record<ModelStep, CostStep> = {
  plan: 'plan',
  draft: 'draft',
  check: 'check',
  image: 'render',
  video: 'render',
  voice: 'render',
};

/** Tokens for text, images, seconds of video, characters of speech. */
export type CostUnit = 'tokens' | 'images' | 'seconds' | 'characters';

export type BudgetRefusalReason = 'ai_disabled' | 'step_disabled' | 'over_budget';

export type ReserveResult =
  { ok: true; reservationId: string } | { ok: false; reason: BudgetRefusalReason; message: string };

/** A hold on part of the weekly budget, made before a paid call. */
export interface Reservation {
  readonly reservationId: string;
  readonly step: CostStep;
  readonly estimateUsd: number;
}

/** What one call really cost; maps one-to-one onto the server's cost log entry. */
export interface CostRecord {
  step: CostStep;
  provider: Provider;
  model: string;
  units: number;
  /** What `units` counts. */
  unit: CostUnit;
  usd: number;
}

/**
 * The budget every paid call goes through (docs/how-it-works.md: reserve an estimate, record the
 * real cost, refuse past the weekly cap). The server backs it with `reserveBudget`, `recordCost`
 * and `releaseReservation` (apps/server/src/store/costs.ts); this package only calls it.
 *
 * Contract:
 * - `reserve` runs before the provider is called. A refusal (AI off, step off, over the cap) is
 *   a result, not a throw; the adapter turns it into BudgetRefusedError and makes no call.
 * - Estimates and costs are always numbers. A model with no price never reaches the budget: the
 *   adapter throws UnpricedModelError first, because an unknown cost cannot be checked
 *   against a cap (price it in the models config, at 0 for a local model).
 * - After a successful call the adapter calls `settle` once with the real cost. After a failed
 *   call it calls `release` once, unless the provider reported usage for the failure, in which
 *   case it settles that cost instead.
 * - If `release` itself fails the adapter throws an AggregateError holding both errors; the
 *   server's reservations also expire on their own.
 */
export interface Budget {
  reserve(input: {
    step: CostStep;
    estimateUsd: number;
    provider: Provider;
    model: string;
  }): Promise<ReserveResult>;
  settle(reservation: Reservation, cost: CostRecord): Promise<void>;
  release(reservation: Reservation): Promise<void>;
}
