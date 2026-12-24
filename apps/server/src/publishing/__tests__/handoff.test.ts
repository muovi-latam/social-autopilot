import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MUSIC_LIBRARY_NOTE, platformSchema } from '@social-autopilot/core';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import { SCHEDULING_FACTS, TIKTOK_MUSIC_FACT, buildPostingKit, kitText } from '../kit.js';
import { createManualPosting, reminderState } from '../manual.js';
import { createMemoryPublicationStore } from '../memoryPublicationStore.js';
import { PLATFORM_PAGES, X_INTENT_MAX_URL, openLink } from '../platformLinks.js';
import { weekRange } from '../weekArchive.js';
import { readStoredZip } from '../zip.js';
import { isSafeEntryPath, zipStream } from '../zipStream.js';
import { POST_ID, VERSION_ID, postFixture } from './fixtures.js';

/** Issue #46, part A, without a database. Fictional data only. */

const limits = await loadPlatformLimits();
const TZ = 'America/Argentina/Buenos_Aires';
const kitOf = (post: ReturnType<typeof postFixture>) => {
  const kit = buildPostingKit({ post, timeZone: TZ, limits });
  if (!kit) throw new Error('no kit');
  return kit;
};
const music = {
  mood: 'warm, reassuring',
  tempo: 'slow, about 80 BPM',
  genre: 'acoustic',
  searchTerms: ['soft acoustic guitar', 'calm morning'],
};

describe('"Open in <platform>": one documented page per platform', () => {
  /** The hosts each platform's page and its source may be on. */
  const ALLOWED: Record<string, { page: string; source: RegExp }> = {
    x: { page: 'x.com', source: /^docs\.x\.com$/ },
    instagram: { page: 'business.facebook.com', source: /^www\.facebook\.com$/ },
    facebook: { page: 'business.facebook.com', source: /^www\.facebook\.com$/ },
    youtube: { page: 'studio.youtube.com', source: /^support\.google\.com$/ },
    linkedin: { page: 'www.linkedin.com', source: /^www\.linkedin\.com$/ },
    tiktok: { page: 'www.tiktok.com', source: /^newsroom\.tiktok\.com$/ },
  };

  it('has every platform, on https, on the platform’s own host, with its source', () => {
    expect(Object.keys(PLATFORM_PAGES).sort()).toEqual([...platformSchema.options].sort());
    for (const [platform, page] of Object.entries(PLATFORM_PAGES)) {
      const url = new URL(page.url);
      const source = new URL(page.source);
      expect(url.protocol, platform).toBe('https:');
      expect(url.search, platform).toBe('');
      expect(url.hostname, platform).toBe(ALLOWED[platform]?.page);
      expect(source.protocol, platform).toBe('https:');
      expect(source.hostname, platform).toMatch(ALLOWED[platform]?.source ?? /^$/);
    }
    expect(PLATFORM_PAGES.linkedin.url).toBe('https://www.linkedin.com/feed/');
    expect(PLATFORM_PAGES.instagram.url).toBe('https://business.facebook.com/');
    expect(PLATFORM_PAGES.youtube.url).toBe('https://studio.youtube.com/');
    expect(PLATFORM_PAGES.tiktok.url).toBe('https://www.tiktok.com/tiktokstudio');
  });

  it('prefills text only on X, the one documented intent', () => {
    const prefilling = Object.entries(PLATFORM_PAGES).filter(([, p]) => p.prefillsText);
    expect(prefilling.map(([platform]) => platform)).toEqual(['x']);
    for (const platform of ['instagram', 'facebook', 'youtube', 'linkedin', 'tiktok'] as const) {
      const link = openLink(platform, 'Wrap the pipes.');
      expect(link.url).toBe(PLATFORM_PAGES[platform].url);
      expect(link.prefilled).toBe(false);
    }
    const x = openLink('x', 'Wrap the pipes & check the tap? #winter');
    expect(x.url).toBe(
      `https://x.com/intent/tweet?text=${encodeURIComponent('Wrap the pipes & check the tap? #winter')}`,
    );
    expect(new URL(x.url).searchParams.get('text')).toBe('Wrap the pipes & check the tap? #winter');
    expect(x.prefilled).toBe(true);
  });

  it('keeps the X address under its length limit, never cutting the text', () => {
    // 280 characters of a script that encodes to 9 bytes each fits; far more does not.
    const fits = 'á'.repeat(280);
    expect(openLink('x', fits).url.length).toBeLessThanOrEqual(X_INTENT_MAX_URL);
    expect(openLink('x', fits).prefilled).toBe(true);
    const long = '漢'.repeat(400);
    const link = openLink('x', long);
    expect(link).toMatchObject({ url: 'https://x.com/intent/tweet', prefilled: false });
    expect(openLink('x', '   ')).toMatchObject({
      url: 'https://x.com/intent/tweet',
      prefilled: false,
    });
  });

  it('copies the first thread part on the way and opens X with it', () => {
    const thread = ['Part one.', 'Part two.', 'Part three.'];
    const kit = kitOf(
      postFixture({ platform: 'x', content: { text: thread.join('\n\n---\n\n'), thread } }),
    );
    expect(kit.open).toMatchObject({ copyId: 'post-1', prefilled: true });
    expect(new URL(kit.open.url).searchParams.get('text')).toBe('Part one.');
    expect(kit.copy.filter((c) => c.part).map((c) => c.part?.n)).toEqual([1, 2, 3]);
  });

  it('copies the description for YouTube and the caption elsewhere', () => {
    const yt = kitOf(
      postFixture({
        platform: 'youtube',
        format: 'video',
        content: { title: 'Keep pipes from freezing', text: 'How to wrap them.' },
      }),
    );
    expect(yt.open).toMatchObject({ copyId: 'description', url: 'https://studio.youtube.com/' });
    const ig = kitOf(postFixture({ platform: 'instagram', format: 'image' }));
    expect(ig.open).toMatchObject({ copyId: 'text', url: 'https://business.facebook.com/' });
  });
});

describe('kit tips: only the facts checked in issue #46', () => {
  const tipsOf = (platform: Parameters<typeof postFixture>[0]['platform'], format = 'text') =>
    kitOf(postFixture({ platform, format: format as never })).tips.join(' ');

  it('gives LinkedIn’s scheduling windows and the multi-photo limit', () => {
    const tips = tipsOf('linkedin', 'carousel');
    expect(tips).toContain(SCHEDULING_FACTS.linkedinPersonal);
    expect(tips).toContain(SCHEDULING_FACTS.linkedinCompany);
    expect(tips).toMatch(/10 minutes to 3 months/);
    expect(tips).toMatch(/1 hour to 3 months/);
    expect(tips).toMatch(/several photos cannot be scheduled/);
  });

  it('points YouTube to the Visibility step', () => {
    expect(tipsOf('youtube', 'video')).toContain(SCHEDULING_FACTS.youtube);
  });

  it('names no limit for Business Suite, X and TikTok Studio (unconfirmed)', () => {
    for (const platform of ['instagram', 'facebook', 'x', 'tiktok'] as const) {
      const scheduling = kitOf(postFixture({ platform }))
        .tips.filter((t) => /schedul/i.test(t))
        .join(' ');
      expect(scheduling, platform).toMatch(/Mark it as scheduled/);
      expect(scheduling, platform).not.toMatch(/\d/);
    }
  });

  it('shows the music with the commercial-library note, TikTok’s from its own help', () => {
    const tiktok = kitOf(postFixture({ platform: 'tiktok', format: 'video', content: { music } }));
    expect(tiktok.music).toEqual(music);
    expect(tiktok.musicNote).toBe(TIKTOK_MUSIC_FACT);
    expect(tiktok.tips).toContain(TIKTOK_MUSIC_FACT);
    for (const platform of ['instagram', 'youtube'] as const) {
      const kit = kitOf(postFixture({ platform, format: 'video', content: { music } }));
      expect(kit.musicNote, platform).toBe(MUSIC_LIBRARY_NOTE);
    }
    const image = kitOf(
      postFixture({ platform: 'instagram', format: 'image', content: { music } }),
    );
    expect(image.music).toBeNull();
    expect(image.musicNote).toBeNull();
  });
});

describe('the text file of a post', () => {
  it('has every text under its label, threads numbered, alt texts and the music', () => {
    const kit = kitOf(
      postFixture({
        platform: 'instagram',
        format: 'video',
        content: {
          text: 'Wrap the pipes by outside walls.',
          music: { ...music, note: 'Keep the voice audible.' },
        },
        files: [{ kind: 'video', index: 0 }],
      }),
    );
    const text = kitText(kit, {
      timeZone: TZ,
      topicTitle: 'Keep pipes from freezing',
      platformName: 'Instagram',
    });
    expect(text.split('\r\n').slice(0, 3)).toEqual([
      'Instagram video, 2026-01-13 09:00 (America/Argentina/Buenos_Aires)',
      'Topic: Keep pipes from freezing',
      'Version 2',
    ]);
    expect(text).toContain('== Caption ==\r\nWrap the pipes by outside walls.');
    expect(text).toContain('Search for: soft acoustic guitar; calm morning');
    expect(text).toContain('Keep the voice audible.');
    expect(text).toContain(MUSIC_LIBRARY_NOTE);
    expect(text).toContain('2026-01-13-instagram-video-11111111-v2.mp4');
    expect(text).toContain('Post it from: https://business.facebook.com/');
    expect(text.endsWith('\r\n')).toBe(true);
    expect(text).not.toMatch(/[^\r]\n/);
  });

  it('splits YouTube into title, description and tags', () => {
    const kit = kitOf(
      postFixture({
        platform: 'youtube',
        format: 'video',
        content: { title: 'Pipes', text: 'How to wrap them.', hashtags: ['#plumbing', 'winter'] },
      }),
    );
    const text = kitText(kit, { timeZone: TZ, topicTitle: null, platformName: 'YouTube' });
    expect(text).toContain('== Title ==\r\nPipes');
    expect(text).toContain('== Description ==\r\nHow to wrap them.');
    expect(text).toContain('== Tags ==\r\nplumbing, winter');
  });
});

describe('the streamed zip', () => {
  it('refuses unsafe, Windows-reserved, too long or case-colliding paths', () => {
    for (const bad of [
      '../x.txt',
      'a/../b.txt',
      '/abs.txt',
      'a\\b.txt',
      'week/con/text.txt',
      'week/NUL.txt',
      'week/com1',
      'week/trailing.',
      'week/sp ace.txt',
      'week//double.txt',
      `week/${'a'.repeat(181)}`,
      'week/ü.txt',
    ]) {
      expect(isSafeEntryPath(bad), bad).toBe(false);
    }
    expect(
      isSafeEntryPath('week-2026-01-12/2026-01-13-tue/1830-pipes/x-text-1a2b3c4d/text.txt'),
    ).toBe(true);
    expect(() =>
      zipStream([
        { name: 'week/README.txt', data: Buffer.from('a') },
        { name: 'week/readme.txt', data: Buffer.from('b') },
      ]),
    ).toThrow(/duplicate/);
  });

  it('streams files from their readers, in order, readable back', async () => {
    const big = Buffer.alloc(200_000, 7);
    const stream = zipStream([
      { name: 'week/README.txt', data: Buffer.from('hello\r\n') },
      {
        name: 'week/day/video.mp4',
        open: async () => Readable.from([big.subarray(0, 1000), big.subarray(1000)]),
      },
    ]);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const entries = readStoredZip(Buffer.concat(chunks));
    expect(entries.map((e) => e.name)).toEqual(['week/README.txt', 'week/day/video.mp4']);
    expect(entries[0]?.data.toString()).toBe('hello\r\n');
    expect(Buffer.compare(entries[1]?.data ?? Buffer.alloc(0), big)).toBe(0);
  });

  it('fails rather than writing a wrong zip when a file changes between its two reads', async () => {
    let reads = 0;
    const stream = zipStream([
      {
        name: 'week/a.png',
        open: async () => Readable.from([Buffer.from(reads++ === 0 ? 'first' : 'second')]),
      },
    ]);
    await expect(async () => {
      for await (const chunk of stream) void chunk;
    }).rejects.toThrow(/changed/);
  });

  it('covers the brand’s Monday to Monday', () => {
    expect(weekRange('2026-01-12', TZ)).toEqual({
      from: new Date('2026-01-12T03:00:00Z'),
      to: new Date('2026-01-19T03:00:00Z'),
    });
  });
});

describe('scheduled elsewhere: the rules on the in-memory store', () => {
  const seeded = (overrides: Record<string, unknown> = {}) => {
    const store = createMemoryPublicationStore();
    store.seed({
      postId: POST_ID,
      brandId: '55555555-6666-4777-8888-999999999999',
      platform: 'linkedin',
      format: 'text',
      status: 'scheduled',
      scheduledAt: new Date('2026-01-13T12:00:00Z'),
      publishedAt: null,
      manual: true,
      latestVersionId: VERSION_ID,
      latestVersionNumber: 2,
      latestApproved: true,
      blockingReasons: [],
      ...overrides,
    });
    let clock = new Date('2026-01-13T12:05:00Z');
    const posting = createManualPosting({ store, now: () => clock });
    return {
      store,
      posting,
      set: (iso: string) => {
        clock = new Date(iso);
      },
    };
  };
  const body = { versionId: VERSION_ID, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' };

  it('goes scheduled elsewhere → to confirm → posted, and back on undo', async () => {
    const { store, posting, set } = seeded();
    const event = await posting.markScheduled(POST_ID, body, TZ);
    expect(event).toMatchObject({ kind: 'scheduled', scheduledFor: '2026-01-13T21:30:00.000Z' });
    expect(store.post(POST_ID)).toMatchObject({
      status: 'scheduled',
      scheduledAt: new Date('2026-01-13T21:30:00Z'),
    });
    const range = { from: new Date('2026-01-12T00:00:00Z'), to: new Date('2026-01-20T00:00:00Z') };
    expect((await posting.inRange(store.post(POST_ID)?.brandId ?? '', range))[0]?.state).toBe(
      'scheduled_elsewhere',
    );
    set('2026-01-13T21:30:00Z');
    expect((await posting.queue(store.post(POST_ID)?.brandId ?? '', 7)).items[0]?.state).toBe(
      'to_confirm',
    );
    await posting.markPosted(POST_ID, { versionId: VERSION_ID, postedBy: 'Ana' });
    expect(store.post(POST_ID)?.status).toBe('published');
    await expect(posting.undoScheduled(POST_ID, { by: 'Ana', reason: 'x' })).rejects.toMatchObject({
      code: 'conflict',
    });
    await posting.undo(POST_ID, { by: 'Ana', reason: 'Not up yet' });
    expect((await posting.queue(store.post(POST_ID)?.brandId ?? '', 7)).items[0]?.state).toBe(
      'to_confirm',
    );
  });

  it('refuses an unapproved, blocked, API or already scheduled post', async () => {
    for (const [overrides, code] of [
      [{ latestApproved: false }, 'not_approved'],
      [{ blockingReasons: ['render: no finished render'] }, 'blocked'],
      [{ manual: false }, 'conflict'],
      [{ status: 'draft' }, 'not_approved'],
      [{ status: 'published' }, 'conflict'],
    ] as const) {
      const { posting } = seeded(overrides);
      await expect(
        posting.markScheduled(POST_ID, body, TZ),
        JSON.stringify(overrides),
      ).rejects.toMatchObject({
        code,
      });
    }
    const { posting } = seeded();
    await posting.markScheduled(POST_ID, body, TZ);
    await expect(posting.markScheduled(POST_ID, body, TZ)).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      posting.markScheduled(POST_ID, { ...body, versionId: POST_ID }, TZ),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('undoes within 10 minutes, back to approved when it had no time', async () => {
    const { store, posting, set } = seeded({ status: 'approved', scheduledAt: null });
    await posting.markScheduled(POST_ID, body, TZ);
    set('2026-01-13T12:14:59Z');
    expect((await posting.history(POST_ID)).scheduleUndoUntil).toBe('2026-01-13T12:15:00.000Z');
    await posting.undoScheduled(POST_ID, { by: 'Ana', reason: 'Wrong time' });
    expect(store.post(POST_ID)).toMatchObject({
      status: 'approved',
      scheduledAt: null,
      elsewhere: null,
    });

    await posting.markScheduled(POST_ID, { ...body, time: '19:00' }, TZ);
    set('2026-01-13T12:25:00Z');
    await expect(
      posting.undoScheduled(POST_ID, { by: 'Ana', reason: 'Wrong time' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await posting.history(POST_ID)).scheduleUndoUntil).toBeNull();
    await posting.notPosted(POST_ID, { by: 'Ana', reason: 'Deleted it there' });
    expect(store.post(POST_ID)).toMatchObject({
      status: 'draft',
      scheduledAt: null,
      elsewhere: null,
    });
    expect(store.events().map((e) => e.kind)).toEqual([
      'scheduled',
      'unscheduled',
      'scheduled',
      'not_posted',
    ]);
  });

  it('keeps the reminder states apart', () => {
    const at = new Date('2026-01-13T12:00:00Z');
    expect(reminderState(at, new Date('2026-01-13T11:00:00Z'))).toBe('upcoming');
    expect(reminderState(at, new Date('2026-01-13T12:30:00Z'))).toBe('due');
    expect(reminderState(at, new Date('2026-01-13T14:00:00Z'))).toBe('overdue');
    const elsewhere = { scheduledFor: at };
    expect(reminderState(at, new Date('2026-01-13T11:00:00Z'), elsewhere)).toBe(
      'scheduled_elsewhere',
    );
    expect(reminderState(at, new Date('2026-01-13T14:00:00Z'), elsewhere)).toBe('to_confirm');
  });
});
