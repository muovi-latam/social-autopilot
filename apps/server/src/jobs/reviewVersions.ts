import type { Runtime } from '../runtime.js';

/**
 * The model-based check (issue #10): every REVIEW_SWEEP_CRON tick, the worker asks the `check`
 * step's model to score the latest version of draft posts that have no score yet. Never
 * blocking; a version without a `check` model gets an info note instead.
 */
export const REVIEW_VERSIONS_QUEUE = 'review-versions';

export async function runReviewVersions(runtime: Pick<Runtime, 'reviewPending'>): Promise<void> {
  await runtime.reviewPending();
}
