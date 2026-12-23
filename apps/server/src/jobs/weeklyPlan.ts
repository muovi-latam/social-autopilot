/**
 * Placeholder for the weekly planning run (docs/design.md §1, steps 1–2).
 * It does nothing yet; it exists so the schedule and the worker can be tested end to end.
 */
export const WEEKLY_PLAN_QUEUE = 'weekly-plan';

export async function runWeeklyPlan(log: (message: string) => void = console.log): Promise<void> {
  log('weekly-plan: no-op (planner not implemented yet)');
}
