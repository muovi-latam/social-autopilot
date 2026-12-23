import { describe, expect, it } from 'vitest';
import {
  createPostSchema,
  proposeTopicSchema,
  recordCostSchema,
  reviewVersionSchema,
} from '../records.js';
import { addDays, isWeekStart, weekBounds, weekStartOf } from '../week.js';
import { plannedTopicPayloadSchema, updateTopicSchema } from '../planning.js';

const brandId = '00000000-0000-4000-8000-000000000001';
const topicId = '00000000-0000-4000-8000-000000000002';

describe('weeks', () => {
  it('starts every week on Monday 00:00 UTC', () => {
    expect(weekStartOf(new Date('2026-01-05T00:00:00Z'))).toBe('2026-01-05'); // Monday
    expect(weekStartOf(new Date('2026-01-11T23:59:59Z'))).toBe('2026-01-05'); // Sunday
    expect(weekStartOf(new Date('2026-01-12T00:00:00Z'))).toBe('2026-01-12');
    expect(weekStartOf(new Date('2026-01-01T10:00:00Z'))).toBe('2025-12-29'); // across a year
  });

  it('gives the half-open bounds of a week', () => {
    const { start, end } = weekBounds('2026-01-05');
    expect(start.toISOString()).toBe('2026-01-05T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-01-12T00:00:00.000Z');
  });

  it('recognises Mondays only', () => {
    expect(isWeekStart('2026-01-05')).toBe(true);
    expect(isWeekStart('2026-01-06')).toBe(false);
    expect(isWeekStart('2026-02-30')).toBe(false);
  });
});

describe('planning shapes', () => {
  it('moves dates by calendar days across months and years', () => {
    expect(addDays('2026-01-05', 7)).toBe('2026-01-12');
    expect(addDays('2025-12-29', 7)).toBe('2026-01-05');
    expect(addDays('2026-03-02', -1)).toBe('2026-03-01');
  });

  it('reads an empty topic payload with defaults', () => {
    expect(plannedTopicPayloadSchema.parse({})).toMatchObject({
      angle: '',
      platforms: [],
      flags: [],
      ruleViolations: [],
      evergreen: false,
    });
  });

  it('accepts only known topic edits, and at least one', () => {
    expect(updateTopicSchema.safeParse({}).success).toBe(false);
    expect(updateTopicSchema.safeParse({ status: 'approved' }).success).toBe(false);
    expect(updateTopicSchema.parse({ title: ' New title ' })).toEqual({ title: 'New title' });
  });
});

describe('write inputs', () => {
  it('refuses a topic week that is not a Monday', () => {
    const base = { brandId, title: 'Leak checklist', format: 'carousel' as const };
    expect(proposeTopicSchema.safeParse({ ...base, weekStart: '2026-01-05' }).success).toBe(true);
    expect(proposeTopicSchema.safeParse({ ...base, weekStart: '2026-01-07' }).success).toBe(false);
  });

  it('requires an approver', () => {
    const id = '00000000-0000-4000-8000-000000000003';
    expect(reviewVersionSchema.safeParse({ postVersionId: id, approver: '  ' }).success).toBe(
      false,
    );
    expect(reviewVersionSchema.safeParse({ postVersionId: id, approver: 'Ana' }).success).toBe(
      true,
    );
  });

  it('fills defaults for a new post', () => {
    const parsed = createPostSchema.parse({
      topicId,
      platform: 'linkedin',
      content: { text: 'Hello' },
      createdBy: 'drafter',
    });
    expect(parsed.publishMode).toBe('manual');
    expect(parsed.content.media).toEqual([]);
  });

  it('refuses a cost for an unknown step or a negative amount', () => {
    const base = { brandId, provider: 'example-ai', units: 10, usd: 0.01 };
    expect(recordCostSchema.safeParse({ ...base, step: 'plan' }).success).toBe(true);
    expect(recordCostSchema.safeParse({ ...base, step: 'dream' }).success).toBe(false);
    expect(recordCostSchema.safeParse({ ...base, step: 'plan', usd: -1 }).success).toBe(false);
  });
});
