import { describe, expect, it } from 'vitest';
import { checkRules } from '../checkRules.js';
import type { BrandRulesInput } from '../schemas.js';

const rules: BrandRulesInput = {
  banned_words: ['cheapest', 'gas line'],
  banned_claims: [
    {
      id: 'absolute-guarantee',
      pattern: '\\b(100%|fully)\\s+guaranteed\\b',
      message: 'No guarantees.',
    },
  ],
  required_disclosures: [{ when: 'ai_image', text: 'Image generated with AI' }],
  contact_data: {
    phone: 'forbid',
    email: 'forbid',
    url: 'allowlist',
    allowed_domains: ['acme.example'],
  },
  off_limits_topics: [{ topic: 'politics', keywords: ['election'] }],
  never_mention: ['Globex Pipes'],
};

const kinds = (text: string, conditions: ('ai_image' | 'sponsored')[] = []) =>
  checkRules(text, rules, { conditions }).map((v) => `${v.kind}:${v.rule}`);

describe('checkRules', () => {
  it('passes clean text', () => {
    expect(checkRules('Slow drain? Clean the stopper first.', rules)).toEqual([]);
  });

  it('flags a banned word as a whole word, in any case', () => {
    const violations = checkRules('We are the CHEAPEST in town.', rules);
    expect(violations).toEqual([
      {
        kind: 'banned_word',
        rule: 'cheapest',
        message: 'banned word "cheapest"',
        match: 'CHEAPEST',
        index: 11,
      },
    ]);
  });

  it('does not flag a banned word inside a longer word', () => {
    expect(kinds('Cheapestly priced')).toEqual([]);
  });

  it('flags a banned phrase', () => {
    expect(kinds('Never touch a gas line yourself.')).toEqual(['banned_word:gas line']);
  });

  it('flags a banned claim by regex, case-insensitive by default', () => {
    const [violation] = checkRules('Every repair is 100% Guaranteed.', rules);
    expect(violation).toMatchObject({
      kind: 'banned_claim',
      rule: 'absolute-guarantee',
      message: 'No guarantees.',
      match: '100% Guaranteed',
    });
  });

  it('flags a missing disclosure only when its condition applies', () => {
    const text = 'A clean kitchen sink.';
    expect(kinds(text)).toEqual([]);
    expect(kinds(text, ['ai_image'])).toEqual(['missing_disclosure:ai_image']);
    expect(kinds(`${text} image generated with AI.`, ['ai_image'])).toEqual([]);
  });

  it('flags phone numbers in common formats', () => {
    expect(kinds('Call +1 (555) 010-2030 today')).toEqual(['contact_data:phone']);
    expect(kinds('Llamá al 11 4567-8901')).toEqual(['contact_data:phone']);
  });

  it('does not take years, ranges or short numbers for phones', () => {
    expect(kinds('Since 2019. Prices for 2025-2026. Open 9-17.')).toEqual([]);
  });

  it('flags e-mail addresses', () => {
    expect(kinds('Write to hello@acme.example')).toEqual(['contact_data:email']);
  });

  it('flags links outside the allowlist and accepts allowed domains', () => {
    expect(kinds('Book at https://acme.example/book or www.shop.acme.example')).toEqual([]);
    expect(kinds('Details at https://elsewhere.test/x')).toEqual(['contact_data:url']);
    expect(kinds('Details at othersite.com/page')).toEqual(['contact_data:url']);
  });

  it('flags never-mention names and off-limits keywords', () => {
    expect(kinds('Better than Globex Pipes, and no election talk.')).toEqual([
      'never_mention:Globex Pipes',
      'off_limits_topic:politics',
    ]);
  });

  it('returns violations sorted by position, missing disclosures last', () => {
    const result = kinds('Cheapest! Mail us at a@b.com', ['ai_image']);
    expect(result).toEqual([
      'banned_word:cheapest',
      'contact_data:email',
      'missing_disclosure:ai_image',
    ]);
  });

  it('applies defaults: contact data is forbidden when no policy is given', () => {
    expect(checkRules('see https://x.com', {}).map((v) => v.rule)).toEqual(['url']);
  });

  it('rejects rules with an invalid regex', () => {
    expect(() =>
      checkRules('x', { banned_claims: [{ id: 'bad', pattern: '(', message: 'm' }] }),
    ).toThrow(/invalid regular expression/);
  });
});

describe('checkRules on long text', () => {
  // The contact-data patterns used to rescan to the end of the text from every position, so
  // text with no spaces took about 10 s at 63,000 characters. The bound is generous; the
  // linear version takes a few milliseconds.
  it.each([
    ['letters with no spaces', 'a'.repeat(63_000)],
    ['spaced digits', '1 '.repeat(30_000)],
    ['dotted letters', 'x.'.repeat(30_000)],
  ])('stays fast on %s', (_name, text) => {
    const started = performance.now();
    checkRules(text, rules);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('still finds an e-mail and a phone number in ordinary text', () => {
    const findings = checkRules('Escribí a ana@example.com o llamá al +54 11 4444 5555.', {
      contact_data: { phone: 'forbid', email: 'forbid', url: 'allow' },
    });
    expect(findings.map((f) => f.rule).sort()).toEqual(
      expect.arrayContaining([expect.stringMatching(/email/), expect.stringMatching(/phone/)]),
    );
  });
});
