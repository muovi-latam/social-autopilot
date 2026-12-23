/** Weeks start on Monday 00:00 UTC (docs/design.md §5: the budget is weekly). */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The Monday of the week `at` falls in, as `YYYY-MM-DD` (UTC). */
export function weekStartOf(at: Date): string {
  const daysSinceMonday = (at.getUTCDay() + 6) % 7;
  const monday = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - daysSinceMonday * DAY_MS,
  );
  return monday.toISOString().slice(0, 10);
}

/** The half-open interval [start, end) of the week starting on `weekStart` (`YYYY-MM-DD`). */
export function weekBounds(weekStart: string): { start: Date; end: Date } {
  const start = new Date(`${weekStart}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) throw new Error(`invalid week start: ${weekStart}`);
  return { start, end: new Date(start.getTime() + 7 * DAY_MS) };
}

/** True when `date` (`YYYY-MM-DD`) is a real calendar date and a Monday. */
export function isWeekStart(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date &&
    parsed.getUTCDay() === 1
  );
}

/** `date` (`YYYY-MM-DD`) moved by `days` calendar days, as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) throw new Error(`invalid date: ${date}`);
  return new Date(parsed.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}
