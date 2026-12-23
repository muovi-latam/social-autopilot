import { describe, expect, it } from 'vitest';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import {
  buildPostingKit,
  chapterProblems,
  kitBaseName,
  parseChapters,
  safeSegment,
} from '../kit.js';
import { PERMALINK_DOMAINS, checkPermalink, composeLink } from '../platformLinks.js';
import { buildZip, crc32, isSafeEntryName, readStoredZip } from '../zip.js';
import { postFixture } from './fixtures.js';

const limits = await loadPlatformLimits();
const TZ = 'America/Argentina/Buenos_Aires';
const kitOf = (post: ReturnType<typeof postFixture>) => {
  const kit = buildPostingKit({ post, timeZone: TZ, limits });
  if (!kit) throw new Error('no kit');
  return kit;
};

describe('the posting kit, per platform', () => {
  it('gives an X thread each part with its own copy and number, and prefills part 1 on X', () => {
    const thread = [
      'Pipes by outside walls freeze first.',
      'Wrap them in foam.',
      'Done? Share it.',
    ];
    const kit = kitOf(
      postFixture({ platform: 'x', content: { text: thread.join('\n\n---\n\n'), thread } }),
    );
    expect(kit.copy.map((c) => [c.label, c.text, c.part])).toEqual([
      ['Post 1 of 3', thread[0], { n: 1, of: 3 }],
      ['Post 2 of 3', thread[1], { n: 2, of: 3 }],
      ['Post 3 of 3', thread[2], { n: 3, of: 3 }],
    ]);
    expect(kit.compose?.url).toBe(
      `https://x.com/intent/tweet?text=${encodeURIComponent(thread[0] ?? '')}`,
    );
    expect(kit.tips.join(' ')).toMatch(/reply to your own post/);
    expect(kit.tips.join(' ')).toMatch(/280 weighted characters/);
  });

  it('gives a single X post one copy field', () => {
    const kit = kitOf(postFixture({ platform: 'x', content: { text: 'One post. #plumbing' } }));
    expect(kit.copy).toEqual([{ id: 'text', label: 'Post', text: 'One post. #plumbing' }]);
  });

  it('splits YouTube into title, description, tags and chapters, separately', () => {
    const description = [
      'How to keep pipes from freezing.',
      '',
      '00:00 Why pipes burst',
      '00:15 Where to wrap',
      '00:40 When to call us',
      '',
      '#plumbing #winter',
    ].join('\n');
    const kit = kitOf(
      postFixture({
        platform: 'youtube',
        format: 'video',
        content: {
          title: 'Keep pipes from freezing',
          text: description,
          hashtags: ['#plumbing', 'winter'],
        },
        files: [{ kind: 'video', index: 0 }],
      }),
    );
    const byId = Object.fromEntries(kit.copy.map((c) => [c.id, c.text]));
    expect(Object.keys(byId)).toEqual(['title', 'description', 'tags', 'chapters']);
    expect(byId.title).toBe('Keep pipes from freezing');
    expect(byId.description).toBe(description);
    expect(byId.tags).toBe('plumbing, winter');
    expect(byId.chapters).toBe('00:00 Why pipes burst\n00:15 Where to wrap\n00:40 When to call us');
    expect(kit.tips.join(' ')).not.toMatch(/will not show these chapters/);
    expect(kit.tips.join(' ')).toMatch(/at most 180 seconds/);
    expect(kit.compose).toEqual(expect.objectContaining({ url: 'https://studio.youtube.com/' }));
    expect(kit.files.map((f) => f.name)).toEqual(['2026-01-13-youtube-video-11111111-v2.mp4']);
  });

  it('flags YouTube chapters that YouTube would not show', () => {
    const chapters = parseChapters('0:05 Start\n0:10 Too soon');
    expect(chapterProblems(chapters, { first: '00:00', minCount: 3, minSeconds: 10 })).toEqual([
      'the first chapter must start at 00:00',
      'at least 3 chapters',
      'each chapter at least 10 seconds long',
    ]);
    expect(parseChapters('no chapters here\n12 tips')).toEqual([]);
  });

  it('adds the first comment for LinkedIn and TikTok when the draft has one', () => {
    for (const platform of ['linkedin', 'tiktok'] as const) {
      const kit = kitOf(
        postFixture({
          platform,
          content: { text: 'What we learned.', firstComment: 'Full guide: example.com/guide' },
        }),
      );
      expect(kit.copy.map((c) => c.id)).toEqual(['text', 'first-comment']);
      expect(kit.copy[1]?.text).toBe('Full guide: example.com/guide');
      expect(kit.tips.join(' ')).toMatch(/first comment/);
      expect(kit.compose).toBeNull();
    }
    const without = kitOf(postFixture({ platform: 'linkedin' }));
    expect(without.copy.map((c) => c.id)).toEqual(['text']);
  });

  it('numbers carousel slides, offers a zip, and copies the alt text', () => {
    const kit = kitOf(
      postFixture({
        platform: 'instagram',
        format: 'carousel',
        content: {
          mediaPlan: {
            templateId: 'tips',
            slots: [
              { slot: 'cover', source: 'none', query: null, prompt: null, alt: 'A wrapped pipe' },
            ],
          },
        },
        files: [2, 0, 1].map((index) => ({ kind: 'image' as const, index })),
      }),
    );
    expect(kit.files.map((f) => [f.index, f.name])).toEqual([
      [0, '2026-01-13-instagram-carousel-11111111-v2-slide-01.png'],
      [1, '2026-01-13-instagram-carousel-11111111-v2-slide-02.png'],
      [2, '2026-01-13-instagram-carousel-11111111-v2-slide-03.png'],
    ]);
    expect(kit.archiveName).toBe('2026-01-13-instagram-carousel-11111111-v2.zip');
    expect(kit.copy.map((c) => c.label)).toEqual(['Caption', 'Alt text (cover)']);
    expect(kit.tips.join(' ')).toMatch(/at most 20/);
    expect(kit.tips.join(' ')).toMatch(/not clickable/);
    expect(kit.compose).toBeNull();
  });

  it('is not ready for an unapproved version, and says why', () => {
    const kit = kitOf(postFixture({ platform: 'facebook', status: 'draft', approved: false }));
    expect(kit.ready).toBe(false);
    expect(kit.notReadyReason).toMatch(/draft/);
    expect(kitOf(postFixture({ platform: 'facebook' })).ready).toBe(true);
  });

  it('notes AI-generated media', () => {
    const kit = kitOf(
      postFixture({
        platform: 'tiktok',
        format: 'video',
        files: [{ kind: 'video', index: 0 }],
        aiBadge: true,
      }),
    );
    expect(kit.tips.join(' ')).toMatch(/AI-generated media/);
    expect(kit.tips.join(' ')).toMatch(/cover frame/);
  });
});

describe('file names and the zip', () => {
  it('builds names from safe parts only', () => {
    expect(safeSegment('../../etc/passwd')).toBe('etc-passwd');
    expect(safeSegment('Ñandú ✨ /\\:*?')).toBe('nandu');
    expect(safeSegment('')).toBe('x');
    const post = postFixture({ platform: 'instagram', scheduledAt: null });
    const version = post.versions[0];
    if (!version) throw new Error('no version');
    expect(kitBaseName(post, version, TZ)).toBe('unscheduled-instagram-text-11111111-v2');
  });

  it('refuses unsafe entry names', () => {
    for (const name of [
      '../a.png',
      'a/b.png',
      'a\\b.png',
      '.hidden',
      '',
      'a..b.png',
      'é.png',
      'a\u0000.png',
    ]) {
      expect(isSafeEntryName(name)).toBe(false);
      expect(() => buildZip([{ name, data: new Uint8Array([1]) }])).toThrow(/unsafe/);
    }
    expect(() =>
      buildZip([
        { name: 'a.png', data: new Uint8Array([1]) },
        { name: 'a.png', data: new Uint8Array([2]) },
      ]),
    ).toThrow(/duplicate/);
  });

  it('is deterministic and readable back', () => {
    const entries = [
      { name: 'slide-01.png', data: Buffer.from('first') },
      { name: 'slide-02.png', data: Buffer.from('second') },
    ];
    const a = buildZip(entries);
    const b = buildZip(entries.map((e) => ({ ...e, data: Buffer.from(e.data) })));
    expect(a.equals(b)).toBe(true);
    expect(readStoredZip(a).map((e) => [e.name, Buffer.from(e.data).toString()])).toEqual([
      ['slide-01.png', 'first'],
      ['slide-02.png', 'second'],
    ]);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});

describe('platform links', () => {
  it('accepts permalinks on the platform domain only', () => {
    expect(checkPermalink('x', 'https://x.com/acme/status/1')).toEqual({
      ok: true,
      url: 'https://x.com/acme/status/1',
    });
    expect(checkPermalink('youtube', 'https://youtu.be/abc').ok).toBe(true);
    expect(
      checkPermalink('linkedin', 'https://www.linkedin.com/feed/update/urn:li:activity:1').ok,
    ).toBe(true);
    for (const [platform, link] of [
      ['x', 'https://x.com.evil.example/status/1'],
      ['x', 'https://evilx.com/status/1'],
      ['x', 'http://x.com/acme/status/1'],
      ['x', 'https://user:pw@x.com/acme'],
      ['x', 'https://x.com:8443/acme'],
      ['linkedin', 'https://x.com/acme'],
      ['tiktok', 'javascript:alert(1)'],
      ['instagram', 'not a link'],
    ] as const) {
      expect(checkPermalink(platform, link).ok, `${platform} ${link}`).toBe(false);
    }
  });

  it('offers compose pages only on the platforms own documented addresses', () => {
    for (const platform of Object.keys(PERMALINK_DOMAINS) as (keyof typeof PERMALINK_DOMAINS)[]) {
      const link = composeLink(platform, 'hello');
      if (!link) continue;
      const host = new URL(link.url).hostname;
      expect(['x.com', 'studio.youtube.com']).toContain(host);
      expect(new URL(link.source).hostname).toMatch(/(^|\.)(x\.com|google\.com)$/);
    }
    expect(composeLink('instagram', 'x')).toBeNull();
    expect(composeLink('facebook', 'x')).toBeNull();
    expect(composeLink('linkedin', 'x')).toBeNull();
    expect(composeLink('tiktok', 'x')).toBeNull();
  });
});
