import type { Runtime } from '../runtime.js';

/**
 * Drafting approved topics (docs/design.md §1, step 4): every DRAFT_SWEEP_CRON tick, the worker
 * drafts the approved topics of this week on that were never tried. A topic whose run failed or
 * was refused waits for a person to ask again (`POST /topics/:id/draft`).
 */
export const DRAFT_APPROVED_QUEUE = 'draft-approved';

export async function runDraftApproved(runtime: Pick<Runtime, 'draftApproved'>): Promise<void> {
  await runtime.draftApproved();
}
