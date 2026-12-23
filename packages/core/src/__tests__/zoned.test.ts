import { describe, expect, it } from 'vitest';
import { isTimeZone, zonedParts, zonedToUtc } from '../zoned.js';

describe('brand time zone helpers', () => {
  it('reads an instant as a date and time in a zone', () => {
    expect(zonedParts('2026-01-13T12:00:00.000Z', 'America/Argentina/Buenos_Aires')).toEqual({
      date: '2026-01-13',
      time: '09:00',
    });
    expect(zonedParts('2026-01-13T02:30:00.000Z', 'America/New_York')).toEqual({
      date: '2026-01-12',
      time: '21:30',
    });
  });

  it('turns a wall time in a zone into an instant, across offsets and DST', () => {
    expect(zonedToUtc('2026-01-13', '09:00', 'America/Argentina/Buenos_Aires')).toBe(
      '2026-01-13T12:00:00.000Z',
    );
    expect(zonedToUtc('2026-07-01', '09:00', 'Europe/Madrid')).toBe('2026-07-01T07:00:00.000Z');
    expect(zonedToUtc('2026-01-01', '09:00', 'Europe/Madrid')).toBe('2026-01-01T08:00:00.000Z');
    expect(zonedToUtc('2026-01-13', '09:00', 'UTC')).toBe('2026-01-13T09:00:00.000Z');
    // 02:30 does not exist on the spring-forward day in New York: the next valid time.
    expect(zonedToUtc('2026-03-08', '02:30', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
  });

  it('round-trips', () => {
    for (const tz of ['Australia/Sydney', 'Asia/Kolkata', 'America/Los_Angeles']) {
      const at = zonedToUtc('2026-05-20', '18:45', tz);
      expect(zonedParts(at, tz)).toEqual({ date: '2026-05-20', time: '18:45' });
    }
  });

  it('knows a real zone from a made-up one', () => {
    expect(isTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    expect(isTimeZone('Mars/Olympus_Mons')).toBe(false);
  });
});
