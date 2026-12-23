import { afterEach, describe, expect, it, vi } from 'vitest';
import { calendarCoverOf } from '@social-autopilot/core';
import { covered, detail, entry } from './calendarFixtures';
import {
  NO_AUDIENCE,
  NO_FILTERS,
  coverOf,
  feedOrder,
  hashParams,
  hashWith,
  matchesFilters,
  parseFilters,
  pollRenders,
  renderInProgress,
  swipeTarget,
  trapTarget,
  viewerKey,
  writeFilters,
} from './calendarView';

describe('calendar filters in the URL', () => {
  it('reads platform, status and audience, ignoring unknown values', () => {
    expect(
      parseFilters(new URLSearchParams('platform=instagram&status=scheduled&audience=bakers')),
    ).toEqual({
      platform: 'instagram',
      status: 'scheduled',
      audience: 'bakers',
    });
    expect(parseFilters(new URLSearchParams('platform=myspace&status=posted&audience='))).toEqual(
      NO_FILTERS,
    );
  });

  it('writes the filters into the hash query, keeping other parameters and dropping unset ones', () => {
    const params = writeFilters(hashParams('#/calendar?status=draft&keep=1'), {
      platform: 'linkedin',
      status: null,
      audience: NO_AUDIENCE,
    });
    expect(hashWith('#/calendar?status=draft&keep=1', params)).toBe(
      '#/calendar?keep=1&platform=linkedin&audience=none',
    );
    expect(
      hashWith('#/calendar?status=draft', writeFilters(new URLSearchParams(), NO_FILTERS)),
    ).toBe('#/calendar');
  });

  it('round-trips through the hash', () => {
    const filters = { platform: 'tiktok', status: 'approved', audience: 'home-cooks' } as const;
    const hash = hashWith('#/calendar', writeFilters(new URLSearchParams(), filters));
    expect(parseFilters(hashParams(hash))).toEqual(filters);
  });
});

describe('matchesFilters', () => {
  const A = '00000000-0000-4000-8000-00000000aaaa';
  const B = '00000000-0000-4000-8000-00000000bbbb';
  const ig = entry({ platform: 'instagram', status: 'draft', topicId: A });
  const li = entry({ platform: 'linkedin', status: 'scheduled', topicId: B });
  const loose = entry({ platform: 'x', status: 'draft', topicId: null });
  const audienceOf = (e: typeof ig) =>
    e.post.topicId === A ? 'bakers' : e.post.topicId === B ? 'cafes' : null;
  const run = (filters: Parameters<typeof matchesFilters>[2]) =>
    [ig, li, loose]
      .filter((e) => matchesFilters(e, audienceOf, filters))
      .map((e) => e.post.platform);

  it('keeps everything without filters', () => {
    expect(run(NO_FILTERS)).toEqual(['instagram', 'linkedin', 'x']);
  });
  it('filters by platform, status and audience together', () => {
    expect(run({ ...NO_FILTERS, platform: 'linkedin' })).toEqual(['linkedin']);
    expect(run({ ...NO_FILTERS, status: 'draft' })).toEqual(['instagram', 'x']);
    expect(run({ ...NO_FILTERS, audience: 'bakers' })).toEqual(['instagram']);
    expect(run({ ...NO_FILTERS, audience: NO_AUDIENCE })).toEqual(['x']);
    expect(run({ platform: 'instagram', status: 'scheduled', audience: null })).toEqual([]);
  });
});

describe('coverOf', () => {
  it('is pending while the detail has not loaded', () => {
    expect(coverOf(undefined)).toEqual({ kind: 'pending', status: 'none' });
  });
  it('says where the render is when there is no finished one', () => {
    const e = entry();
    expect(coverOf(detail(e))).toEqual({ kind: 'pending', status: 'none' });
    expect(coverOf(detail(e, { render: { status: 'queued' } }))).toEqual({
      kind: 'pending',
      status: 'queued',
    });
    expect(coverOf(detail(e, { render: { status: 'failed' } }))).toMatchObject({
      status: 'failed',
    });
  });
  it('is a text post without a template', () => {
    expect(coverOf(detail(entry({ format: 'text' }), { templated: false }))).toEqual({
      kind: 'text',
    });
  });
  it('takes the first slide of a carousel, slides in order', () => {
    const d = detail(entry(), {
      render: {
        status: 'done',
        files: [
          { kind: 'image', index: 2 },
          { kind: 'image', index: 0 },
          { kind: 'image', index: 1 },
        ],
      },
    });
    const cover = coverOf(d);
    expect(cover.kind).toBe('image');
    if (cover.kind !== 'image') return;
    expect(cover.slides.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(cover.file.index).toBe(0);
  });
  it('takes the video of a Reel', () => {
    const d = detail(entry({ format: 'video' }), {
      render: { status: 'done', files: [{ kind: 'video', index: 0 }] },
    });
    expect(coverOf(d).kind).toBe('video');
  });
});

describe('the calendar entry’s cover (calendarCoverOf, computed by the server)', () => {
  it('gives the first slide, its URL and the slide count of the latest finished render', () => {
    const d = detail(entry(), {
      render: {
        status: 'done',
        files: [
          { kind: 'image', index: 1 },
          { kind: 'image', index: 0 },
        ],
      },
    });
    const first = d.renders[0]?.files.find((f) => f.index === 0);
    expect(calendarCoverOf(d)).toEqual({
      kind: 'image',
      renderStatus: 'done',
      file: first,
      url: `/renders/${first?.id}/file`,
      slideCount: 2,
    });
  });
  it('gives the video of a Reel, and the status alone before a render is done', () => {
    const reel = detail(entry({ format: 'video' }), {
      render: { status: 'done', files: [{ kind: 'video', index: 0 }] },
    });
    expect(calendarCoverOf(reel)).toMatchObject({ kind: 'video', slideCount: 1 });
    expect(calendarCoverOf(detail(entry(), { render: { status: 'rendering' } }))).toEqual({
      kind: 'pending',
      renderStatus: 'rendering',
      file: null,
      url: null,
      slideCount: 0,
    });
    expect(calendarCoverOf(detail(entry(), { templated: false })).kind).toBe('text');
  });
});

describe('polling while posts render', () => {
  afterEach(() => vi.useRealTimers());
  const at = (status: 'queued' | 'rendering' | 'done' | 'failed') => {
    const e = entry();
    return covered(e, detail(e, { render: { status } }));
  };

  it('knows which entries are still rendering', () => {
    expect([at('queued'), at('rendering'), at('done'), at('failed')].map(renderInProgress)).toEqual(
      [true, true, false, false],
    );
  });

  it('asks every 10 s while a post shown is queued or rendering, and stops', () => {
    vi.useFakeTimers();
    const tick = vi.fn();
    const stop = pollRenders([at('done'), at('queued')], tick);
    vi.advanceTimersByTime(9_999);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('does not poll when nothing shown is rendering', () => {
    vi.useFakeTimers();
    const tick = vi.fn();
    pollRenders([at('done'), at('failed'), entry()], tick);
    vi.advanceTimersByTime(60_000);
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('feedOrder', () => {
  it('lists the month’s approved, scheduled and published Instagram posts, newest first', () => {
    const older = entry({ status: 'published', publishedAt: '2026-12-02T10:00:00.000Z' });
    const newer = entry({ status: 'scheduled', scheduledAt: '2026-12-20T10:00:00.000Z' });
    const planned = entry({ status: 'approved', plannedFor: '2026-12-10' });
    const draft = entry({ status: 'draft', scheduledAt: '2026-12-21T10:00:00.000Z' });
    const otherPlatform = entry({
      platform: 'facebook',
      status: 'scheduled',
      scheduledAt: '2026-12-22T10:00:00.000Z',
    });
    const otherMonth = entry({ status: 'scheduled', scheduledAt: '2027-01-03T10:00:00.000Z' });
    const order = feedOrder(
      [older, draft, planned, otherPlatform, newer, otherMonth],
      '2026-12',
      'UTC',
    );
    expect(order.map((e) => e.post.id)).toEqual([newer.post.id, planned.post.id, older.post.id]);
  });
  it('places a post on the brand’s local day', () => {
    // 02:00 UTC on 1 January is still 31 December in Buenos Aires (UTC−3).
    const late = entry({ status: 'scheduled', scheduledAt: '2027-01-01T02:00:00.000Z' });
    expect(feedOrder([late], '2026-12', 'America/Argentina/Buenos_Aires')).toHaveLength(1);
    expect(feedOrder([late], '2026-12', 'UTC')).toHaveLength(0);
  });
});

describe('viewer keys', () => {
  it('closes on Escape, even with one slide', () => {
    expect(viewerKey('Escape', 0, 1)).toEqual({ kind: 'close' });
  });
  it('moves between slides with the arrows, Home and End, stopping at the ends', () => {
    expect(viewerKey('ArrowRight', 0, 3)).toEqual({ kind: 'slide', index: 1 });
    expect(viewerKey('ArrowRight', 2, 3)).toEqual({ kind: 'slide', index: 2 });
    expect(viewerKey('ArrowLeft', 0, 3)).toEqual({ kind: 'slide', index: 0 });
    expect(viewerKey('ArrowLeft', 2, 3)).toEqual({ kind: 'slide', index: 1 });
    expect(viewerKey('Home', 2, 3)).toEqual({ kind: 'slide', index: 0 });
    expect(viewerKey('End', 0, 3)).toEqual({ kind: 'slide', index: 2 });
  });
  it('ignores the arrows with a single picture and other keys', () => {
    expect(viewerKey('ArrowRight', 0, 1)).toBeNull();
    expect(viewerKey('a', 0, 3)).toBeNull();
  });
  it('swipes left for the next slide and right for the previous, ignoring short or vertical moves', () => {
    expect(swipeTarget(-80, 5, 0, 3)).toBe(1);
    expect(swipeTarget(80, 5, 1, 3)).toBe(0);
    expect(swipeTarget(-20, 0, 0, 3)).toBe(0);
    expect(swipeTarget(-60, 120, 0, 3)).toBe(0);
    expect(swipeTarget(-80, 0, 2, 3)).toBe(2);
  });
  it('traps Tab inside the dialog', () => {
    expect(trapTarget(3, 4, false)).toBe(0);
    expect(trapTarget(0, 4, true)).toBe(3);
    expect(trapTarget(1, 4, false)).toBeNull();
    expect(trapTarget(-1, 4, false)).toBe(0);
    expect(trapTarget(-1, 4, true)).toBe(3);
    expect(trapTarget(-1, 0, false)).toBeNull();
  });
});
