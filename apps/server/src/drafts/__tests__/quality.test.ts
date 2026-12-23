import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Audience, BrandKit, PostContent } from '@social-autopilot/core';
import { REPO_ROOT } from '../../config.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { checkDraft } from '../checks.js';
import { scoreHook } from '../hookscore.js';
import { fromPythonRegex, loadLexicons } from '../lexicons.js';
import type { PlatformLimits } from '../platformLimits.js';
import { loadPlatformLimits } from '../platformLimits.js';
import type { QualityInput } from '../quality.js';
import { checkQuality, hookOf } from '../quality.js';

let kit: BrandKit;
let limits: PlatformLimits;
beforeAll(async () => {
  kit = await loadExampleKit();
  limits = await loadPlatformLimits();
});

const en: Audience = {
  id: 'homeowners',
  description: 'Homeowners',
  platforms: ['instagram'],
  language: 'en-US',
  cta: false,
};
const es: Audience = { ...en, id: 'duenos', language: 'es-AR' };
const text = (value: string, extra: Partial<PostContent> = {}): PostContent => ({
  text: value,
  media: [],
  hashtags: [],
  ...extra,
});
const run = (over: Partial<QualityInput> & { content: PostContent }) =>
  checkQuality({ platform: 'instagram', format: 'image', kit, limits, audience: en, ...over });
const codes = (checks: { code: string }[]) => checks.map((c) => c.code);

describe('hook score (port of skills/_lib/hookscore.py)', () => {
  it('scores every hook of the shared parity fixture as the Python script does', () => {
    const fixture = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'skills/_lib/tests/fixtures/hookscore_parity.json'), 'utf8'),
    ) as {
      hooks: {
        hook: string;
        score: number;
        verdict: string;
        flags: number;
        checks: Record<string, number>;
      }[];
    };
    expect(fixture.hooks.length).toBeGreaterThanOrEqual(20);
    for (const c of fixture.hooks) {
      const r = scoreHook(c.hook);
      const checks = Object.fromEntries(
        Object.entries(r.checks).map(([k, v]) => [k, Math.round(v.score * 10) / 10]),
      );
      expect({
        hook: c.hook,
        score: Math.round(r.score * 10) / 10,
        verdict: r.verdict,
        flags: r.flags.length,
        checks,
      }).toEqual({
        hook: c.hook,
        score: c.score,
        verdict: c.verdict,
        flags: c.flags,
        checks: c.checks,
      });
    }
  });

  it('reads the hook from the cover slide, the first beat or the first line', () => {
    expect(
      hookOf(
        'carousel',
        text('caption', {
          slides: [
            { headline: 'Cold walls first', body: 'b' },
            { headline: 'x', body: 'y' },
          ],
        }),
      ),
    ).toEqual({ where: 'slide 1 headline', text: 'Cold walls first' });
    expect(
      hookOf('video', text('caption', { script: [{ say: 'Say this', onScreen: 'Show this' }] })),
    ).toEqual({ where: 'beat 1 on screen', text: 'Show this' });
    expect(hookOf('text', text('\nFirst line\nsecond'))).toEqual({
      where: 'first line',
      text: 'First line',
    });
  });

  it('warns on a weak hook and notes a strong one with its score', () => {
    const weak = run({ content: text('Hi guys, in this video I want to talk about bikes') });
    expect(weak.find((c) => c.code === 'hook')).toMatchObject({ severity: 'warning', score: 0 });
    const strong = run({
      content: text('Nunca pagues 300 dólares sin pedir el presupuesto por escrito.'),
      audience: es,
    });
    expect(strong.find((c) => c.code === 'hook')).toMatchObject({ severity: 'info', score: 95 });
  });
});

describe('lexicons (skills/_lib/slop.json, hooks.json)', () => {
  it('compiles every structure and hook formula of the files', () => {
    const lexicons = loadLexicons({}, { fresh: true });
    const slop = JSON.parse(readFileSync(resolve(REPO_ROOT, 'skills/_lib/slop.json'), 'utf8')) as {
      structures: unknown[];
    };
    const hooks = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'skills/_lib/hooks.json'), 'utf8'),
    ) as { hooks: unknown[] };
    expect(lexicons.structures).toHaveLength(slop.structures.length);
    expect(lexicons.hooks).toHaveLength(hooks.hooks.length);
  });

  it('reads Python inline flags, \\U escapes and Unicode word boundaries', () => {
    expect(fromPythonRegex('(?im)^\\s*did you know\\b')?.flags).toBe('imu');
    expect(fromPythonRegex('[\\U0001F680]')?.test('go 🚀')).toBe(true);
    // Python's \b sees "ó" as a letter; JavaScript's ASCII \b would not.
    expect(fromPythonRegex('\\bcomo\\b')?.test('cómo')).toBe(false);
    expect(fromPythonRegex('(?i)\\bno es solo\\b')?.test('No es solo eso')).toBe(true);
    expect(fromPythonRegex('(unclosed')).toBeNull();
  });
});

describe('quality checks', () => {
  it('flags stock phrasing for the audience language only', () => {
    const enChecks = run({ content: text('We leverage seamless solutions to elevate your home.') });
    expect(enChecks.filter((c) => c.code === 'slop').map((c) => c.match?.toLowerCase())).toEqual(
      expect.arrayContaining(['leverage', 'seamless']),
    );
    const esChecks = run({ content: text('Dale like y guardalo para después.'), audience: es });
    expect(esChecks.some((c) => c.code === 'slop' && /dale like/i.test(c.match ?? ''))).toBe(true);
    // An English-only word is not flagged in Spanish.
    expect(
      run({ content: text('Usamos leverage.'), audience: es }).some((c) => c.match === 'leverage'),
    ).toBe(false);
  });

  it('flags long sentences by language', () => {
    const long = Array.from({ length: 28 }, (_, i) => `word${i}`).join(' ') + '.';
    expect(codes(run({ content: text(`Short hook here. ${long}`) }))).toContain('readability');
    // 28 words is within the Spanish limit (30).
    expect(
      run({ content: text(`Un gancho corto. ${long}`), audience: es }).filter(
        (c) => c.code === 'readability' && c.severity === 'warning',
      ),
    ).toEqual([]);
  });

  it('checks hashtag hygiene: duplicates and a tag in the first line', () => {
    const checks = run({
      content: text('Wrap your #pipes tonight\n\n#pipes #Pipes #winter'),
    }).filter((c) => c.code === 'hashtag_hygiene');
    expect(checks.map((c) => c.message)).toEqual([
      expect.stringMatching(/#pipes appears 3 times/i),
      expect.stringMatching(/first line/),
    ]);
  });

  it('flags a banned word or a never-mention name inside a hashtag as a brand rule (blocking)', () => {
    const checks = checkDraft({
      platform: 'instagram',
      format: 'image',
      content: text('Wrap the pipes tonight.\n\n#cheapestplumber #GlobexPipes'),
      kit,
      limits,
      signals: [],
    });
    expect(checks.filter((c) => c.code === 'brand_rule').map((c) => c.match)).toEqual([
      '#cheapestplumber',
      '#GlobexPipes',
    ]);
  });

  it('warns on a link where links are not clickable, and not where they are', () => {
    const ig = run({ content: text('Book at https://acmeplumbing.example/book today.') });
    expect(ig.find((c) => c.code === 'link_policy')).toMatchObject({
      severity: 'warning',
      match: 'https://acmeplumbing.example/book',
    });
    const fb = run({
      platform: 'facebook',
      content: text('Book at https://acmeplumbing.example/book today.'),
    });
    expect(codes(fb)).not.toContain('link_policy');
  });

  it('asks for a call to action only when the audience calls for one', () => {
    const plain = text('Pipes by outside walls freeze first.');
    expect(codes(run({ content: plain }))).not.toContain('cta');
    expect(codes(run({ content: plain, audience: { ...en, cta: true } }))).toContain('cta');
    expect(
      codes(
        run({
          content: text('Pipes freeze first. Save this for the cold snap.'),
          audience: { ...en, cta: true },
        }),
      ),
    ).not.toContain('cta');
    expect(
      codes(
        run({
          content: text('Pipes freeze. Contanos en los comentarios.'),
          audience: { ...es, cta: true },
        }),
      ),
    ).not.toContain('cta');
  });

  it('notes more than one idea: competing calls to action', () => {
    const checks = run({
      content: text(
        'Pipes freeze first. Save this, share it with a neighbour, and follow us. Call us today.',
      ),
    });
    expect(checks.find((c) => c.code === 'one_idea')).toMatchObject({ severity: 'warning' });
  });

  it('notes an opening hashtag and a first line past the visible window', () => {
    const checks = run({
      content: text(
        '#winter is here and your pipes are about to have a very bad week if you leave them bare by the outside walls of the house all night long',
      ),
    });
    expect(checks.filter((c) => c.code === 'caption_length').map((c) => c.where)).toEqual([
      'first line',
      'first line',
    ]);
  });

  it('never returns an error: quality checks guide, they do not block', () => {
    const checks = run({
      content: text(
        'Hi guys, in this video we leverage seamless synergy. #a #a #a https://x.example/y',
      ),
    });
    expect(checks.length).toBeGreaterThan(3);
    expect(checks.every((c) => c.severity !== 'error')).toBe(true);
  });
});
