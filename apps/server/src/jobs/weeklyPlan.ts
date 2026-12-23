import type { Runtime } from '../runtime.js';
import { StoreError } from '../store/index.js';

/**
 * The scheduled weekly planning run (docs/design.md §1, step 2): plans next week. When the
 * week already has proposed topics (someone ran the planner by hand), it leaves them alone.
 */
export const WEEKLY_PLAN_QUEUE = 'weekly-plan';

export async function runWeeklyPlan(
  runtime: Pick<Runtime, 'plan' | 'nextWeekStart'>,
  log: (message: string) => void = console.log,
  now: Date = new Date(),
): Promise<void> {
  const weekStart = runtime.nextWeekStart(now);
  try {
    await runtime.plan({ weekStart, force: false, trigger: 'schedule' });
  } catch (error) {
    if (error instanceof StoreError && error.code === 'conflict') {
      log(`weekly-plan ${weekStart}: skipped, ${error.message}`);
      return;
    }
    throw error;
  }
}
