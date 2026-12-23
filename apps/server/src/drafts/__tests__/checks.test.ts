import { beforeAll, describe, expect, it } from 'vitest';
import type { BrandKit, PostContent } from '@social-autopilot/core';
import { loadExampleKit, signal } from '../../planner/__tests__/fixtures.js';
import { canonicalNumber, checkDraft, figuresIn, stripAiDisclosure } from '../checks.js';
import type { PlatformLimits } from '../platformLimits.js';
import { loadPlatformLimits, textLimits, xWeightedLength, xWeights } from '../platformLimits.js';

let kit: BrandKit;
let limits: PlatformLimits;

beforeAll(async () => {
  kit = await loadExampleKit();
  limits = await loadPlatformLimits();
});

const SIGNALS = [
  signal(
    's-1',
    'Cold snap expected next week: lows of -8 °C, 40% more burst-pipe calls last winter',
  ),
];
const content = (overrides: Partial<PostContent> = {}): PostContent => ({
  text: 'Pipes freeze when it gets this cold. Wrap the ones by outside walls.',
  media: [],
  ...overrides,
});
const codes = (checks: { code: string }[]) => checks.map((c) => c.code);

describe('platform limits from skills/_lib/platforms.json', () => {
  it('reads limits by name, with their verified mark, and never invents one', () => {
    const caption = textLimits(limits, 'instagram', 'caption');
    expect(caption.maxChars).toMatchObject({ verified: true });
    expect(caption.hashtagCapAnnounced).toMatchObject({ verified: false });
    // A format the file does not know has no limits at all.
    expect(textLimits(limits, 'instagram', 'nope').maxChars).toBeNull();
  });

  it('counts X the weighted way: links at a fixed weight, emoji double', () => {
    const w = xWeights(limits);
    const url = need(w.url);
    expect(xWeightedLength('abc', w)).toBe(3);
    expect(xWeightedLength('see https://acmeplumbing.example/a/very/long/path', w)).toBe(4 + url);
    expect(xWeightedLength('🔧', w)).toBe(need(w.emoji));
    expect(xWeightedLength('a', { url: null, emoji: 2, cjk: 2 })).toBeNull();
  });
});

function need<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

describe('checkDraft', () => {
  const check = (
    overrides: Partial<PostContent>,
    platform: 'instagram' | 'x' | 'facebook' | 'youtube' = 'instagram',
    format: 'image' | 'carousel' | 'text' | 'video' = 'image',
  ) => checkDraft({ platform, format, content: content(overrides), kit, limits, signals: SIGNALS });

  it('passes a clean draft', () => {
    expect(check({})).toEqual([]);
  });

  it('flags a verified length limit as a hard error and an unverified one as a warning', () => {
    const max = need(textLimits(limits, 'x', 'post').maxChars).value;
    const [over] = check({ text: 'a'.repeat(max + 1) }, 'x', 'text');
    expect(over).toMatchObject({
      code: 'length',
      severity: 'error',
      hardLimit: true,
      where: 'text',
    });

    // Facebook's post limit is unverified: breaking it is only a warning. (A copy of the file
    // with a lower value keeps the test fast; the real value is tens of thousands.)
    expect(textLimits(limits, 'facebook', 'post').maxChars?.verified).toBe(false);
    const lowered = structuredClone(limits);
    const fbPost = need(lowered.platforms.facebook?.formats.post?.max_chars);
    fbPost.value = 100;
    const [warn] = checkDraft({
      platform: 'facebook',
      format: 'text',
      content: content({ text: 'a '.repeat(60) }),
      kit,
      limits: lowered,
      signals: SIGNALS,
    });
    expect(warn).toMatchObject({ code: 'length', severity: 'warning', hardLimit: false });
  });

  it('checks each post of an X thread against the per-post limit', () => {
    const max = need(textLimits(limits, 'x', 'thread').maxChars).value;
    const thread = ['Short first post.', 'b'.repeat(max + 5)];
    const checks = check({ thread, text: thread.join('\n\n---\n\n') }, 'x', 'text');
    expect(checks).toEqual([expect.objectContaining({ code: 'length', where: 'post 2' })]);
  });

  it('checks the YouTube title against its own limit', () => {
    const max = need(limits.platforms.youtube?.formats.title?.max_chars?.value) as number;
    const checks = check({ title: 't'.repeat(max + 1) }, 'youtube', 'video');
    expect(checks).toEqual([expect.objectContaining({ code: 'length', where: 'title' })]);
  });

  it('warns above the announced hashtag cap and fails above the verified one', () => {
    const cap = need(textLimits(limits, 'instagram', 'caption').hashtagCapAnnounced).value;
    const max = need(textLimits(limits, 'instagram', 'caption').maxHashtags).value;
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(' ');
    expect(check({ text: `Wrap your pipes.\n\n${tags(cap + 1)}` })).toEqual([
      expect.objectContaining({ code: 'hashtags', severity: 'warning' }),
    ]);
    expect(check({ text: `Wrap your pipes.\n\n${tags(max + 1)}` })).toEqual([
      expect.objectContaining({ code: 'hashtags', severity: 'error', hardLimit: true }),
    ]);
  });

  it("checks a carousel's slides against the template's range and the slide guidance", () => {
    const slides = [
      { headline: 'Before the cold snap', body: '' },
      { headline: 'One two three four five six seven eight', body: '' },
    ];
    const checks = check(
      { slides, mediaPlan: { templateId: 'tips-carousel', slots: [] } },
      'instagram',
      'carousel',
    );
    expect(checks).toEqual([
      expect.objectContaining({ code: 'slides', severity: 'error', hardLimit: true }),
      expect.objectContaining({ code: 'slide_text', where: 'slide 2 headline' }),
    ]);
  });

  it('refuses a template of another format or without a size for the platform', () => {
    const checks = check(
      { mediaPlan: { templateId: 'tips-carousel', slots: [] } },
      'facebook',
      'image',
    );
    expect(codes(checks)).toEqual(['template', 'template']);
  });

  it('runs the brand rules on every part, the alt text included', () => {
    const checks = check({
      text: 'The cheapest fix, fully guaranteed.',
      mediaPlan: {
        templateId: 'single-headline',
        slots: [
          {
            slot: 'image',
            source: 'library',
            query: 'pipes',
            prompt: null,
            alt: 'Globex Pipes van',
          },
        ],
      },
    });
    expect(checks.map((c) => [c.code, c.where])).toEqual([
      ['brand_rule', 'text'],
      ['brand_rule', 'text'],
      ['brand_rule', 'image alt text'],
    ]);
  });

  it('requires the AI disclosure when the media plan generates a picture', () => {
    const plan = (source: 'generate' | 'library') => ({
      templateId: 'single-headline',
      slots: [
        {
          slot: 'image',
          source,
          query: source === 'library' ? 'frozen pipe' : null,
          prompt: source === 'generate' ? 'A frosted copper pipe' : null,
          alt: 'A frosted copper pipe',
        },
      ],
    });
    expect(check({ mediaPlan: plan('library') })).toEqual([]);
    expect(check({ mediaPlan: plan('generate') })).toEqual([
      expect.objectContaining({ code: 'missing_disclosure', severity: 'error' }),
    ]);
    expect(
      check({ mediaPlan: plan('generate'), text: `${content().text}\n\nImage generated with AI` }),
    ).toEqual([]);
  });

  it('fails an unresolved placeholder', () => {
    expect(check({ text: 'We fixed {{fact: how many}} pipes last winter.' })).toEqual([
      expect.objectContaining({ code: 'placeholder', match: '{{fact: how many}}' }),
    ]);
  });

  it('flags figures and quotes that are not in the cited signals', () => {
    const checks = check({
      text:
        'Burst-pipe calls rose 40% last winter. A visit costs $120 and takes 2 hours. ' +
        'Lows of -8 °C are coming. 3 signs to watch. “Best plumbers in the whole city” said one client.',
    });
    expect(checks.map((c) => [c.code, c.match])).toEqual([
      ['check_figure', '$120'],
      ['check_figure', '2'],
      ['check_quote', '“Best plumbers in the whole city”'],
    ]);
  });
});

describe('figures', () => {
  it('normalises thousands and decimal separators', () => {
    expect(canonicalNumber('1,200')).toBe('1200');
    expect(canonicalNumber('1.200')).toBe('1200');
    expect(canonicalNumber('1,5')).toBe('1.5');
    expect(canonicalNumber('1.5')).toBe('1.5');
  });

  it('skips small list counts, slide numbers and links, keeps units and currency', () => {
    expect(
      figuresIn('3 tips, slide 2/8, see acmeplumbing.example/page/2024').map((f) => f.raw),
    ).toEqual([]);
    expect(figuresIn('in 2 hours, 15%, US$ 40, 2026').map((f) => f.raw)).toEqual([
      '2',
      '15%',
      'US$ 40',
      '2026',
    ]);
  });
});

describe('an AI label without AI media', () => {
  const check = (overrides: Partial<PostContent>) =>
    checkDraft({
      platform: 'instagram',
      format: 'image',
      content: content(overrides),
      kit,
      limits,
      signals: SIGNALS,
    });
  const plan = (
    slot: Partial<NonNullable<PostContent['mediaPlan']>['slots'][number]>,
  ): PostContent['mediaPlan'] => ({
    templateId: 'single-headline',
    slots: [
      { slot: 'image', source: 'library', query: 'pipe', prompt: null, alt: 'A pipe', ...slot },
    ],
  });
  const ownPhoto = {
    mediaId: '00000000-0000-4000-8000-000000000001',
    kind: 'image' as const,
    source: 'own' as const,
    score: 0.9,
    chosenBy: 'drafter',
  };

  it('flags the kit text and close variants when no slot is AI, as a warning', () => {
    for (const text of [
      'Wrap the pipes by outside walls.\n\nImage generated with AI',
      'Wrap the pipes by outside walls. IMAGE GENERATED WITH AI.',
      'Wrap the pipes by outside walls. This picture was created using AI.',
      'Wrap the pipes. (AI-generated image)',
    ]) {
      const found = check({ text, mediaPlan: plan({ resolved: ownPhoto }) });
      expect(found, text).toContainEqual(
        expect.objectContaining({
          code: 'unneeded_disclosure',
          severity: 'warning',
          hardLimit: false,
        }),
      );
    }
    // A text-only post claiming an AI image is flagged too.
    expect(codes(check({ text: 'Wrap them. Image generated with AI' }))).toContain(
      'unneeded_disclosure',
    );
  });

  it('stays quiet when a slot is AI-generated, or the text does not claim AI media', () => {
    const generated = plan({ source: 'generate', query: null, prompt: 'A pipe' });
    expect(
      codes(check({ text: 'Wrap them. Image generated with AI', mediaPlan: generated })),
    ).not.toContain('unneeded_disclosure');
    const aiLibrary = plan({ resolved: { ...ownPhoto, source: 'ai_generated' } });
    expect(
      codes(check({ text: 'Wrap them. Image generated with AI', mediaPlan: aiLibrary })),
    ).not.toContain('unneeded_disclosure');
    expect(
      codes(check({ text: 'AI can help plumbers schedule visits.', mediaPlan: plan({}) })),
    ).not.toContain('unneeded_disclosure');
  });

  it('strips only the kit text standing on its own, nothing else', () => {
    expect(stripAiDisclosure('Wrap them.\n\nImage generated with AI\n\n#winterprep', kit)).toBe(
      'Wrap them.\n\n#winterprep',
    );
    expect(stripAiDisclosure('Wrap them. Image generated with AI.', kit)).toBe('Wrap them.');
    const variant = 'Wrap them. This picture was created using AI.';
    expect(stripAiDisclosure(variant, kit)).toBe(variant);
    const inside = 'The Image generated with AI badge is gone.';
    expect(stripAiDisclosure(inside, kit)).toBe(inside);
  });
});
