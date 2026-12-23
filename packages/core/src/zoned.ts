/**
 * Wall-clock dates and times in a named time zone (the brand's), without a date library: the
 * calendar shows posts on the brand's days and schedules them at the brand's hours.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** True when `timeZone` is an IANA name this runtime knows. */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function wallClock(utcMs: number, timeZone: string) {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year ?? 1970,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

/** How far the zone's wall clock is ahead of UTC at that instant, in milliseconds. */
export function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const w = wallClock(utcMs, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The zone's calendar date (`YYYY-MM-DD`) and time (`HH:MM`) of an instant. */
export function zonedParts(at: string | Date, timeZone: string): { date: string; time: string } {
  const ms = typeof at === 'string' ? Date.parse(at) : at.getTime();
  if (Number.isNaN(ms)) throw new Error(`invalid instant: ${String(at)}`);
  const w = wallClock(ms, timeZone);
  return {
    date: `${w.year}-${pad(w.month)}-${pad(w.day)}`,
    time: `${pad(w.hour)}:${pad(w.minute)}`,
  };
}

/**
 * The instant (ISO, UTC) at which the zone's wall clock reads `date` `time`. A time skipped by
 * a daylight-saving jump moves forward by the jump; a repeated one takes the first occurrence.
 */
export function zonedToUtc(date: string, time: string, timeZone: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) throw new Error(`expected YYYY-MM-DD and HH:MM, got ${date} ${time}`);
  const wall = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
  const halfDay = 12 * 3_600_000;
  // The offsets on either side of any change near that wall time give the candidate instants.
  const before = wall - zoneOffsetMs(wall - halfDay, timeZone);
  const after = wall - zoneOffsetMs(wall + halfDay, timeZone);
  const valid = [before, after].filter((c) => {
    const p = zonedParts(new Date(c), timeZone);
    return p.date === date && p.time === time;
  });
  const guess = valid.length > 0 ? Math.min(...valid) : before;
  return new Date(guess).toISOString();
}
