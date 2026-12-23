import { describe, expect, it } from 'vitest';
import type { BrandKit } from '@social-autopilot/core';
import type { Proposal } from '../proposals.js';
import { proposeTopicsSchema, reviewProposals } from '../proposals.js';
import { loadExampleKit } from './fixtures.js';

const S1 = '00000000-0000-4000-8000-0000000000b1';
const S2 = '00000000-0000-4000-8000-0000000000b2';

const proposal = (overrides: Partial<Proposal> = {}): Proposal => ({
  title: 'Keep pipes from freezing',
  angle: 'Three checks before the cold snap, and when to call us.',
  format: 'carousel',
  audience: 'homeowners',
  platforms: ['instagram', 'facebook'],
  day: 'tuesday',
  signal_ids: ['s1'],
  evergreen: false,
  why_now: 'A cold snap is forecast (s1).',
  ...overrides,
});

async function review(proposals: Proposal[]) {
  const kit: BrandKit = await loadExampleKit();
  return reviewProposals(proposals, {
    weekStart: '2026-01-12',
    refs: new Map([
      ['s1', S1],
      ['s2', S2],
    ]),
    audiences: kit.audiences,
    rules: kit.rules,
    planRunId: null,
    promptVersion: 'plan.v1',
  });
}

describe('proposal review', () => {
  it('maps short ids to signals and the weekday to a date in the week', async () => {
    const { accepted, rejected } = await review([proposal({ signal_ids: ['s1', 's2', 's1'] })]);
    expect(rejected).toEqual([]);
    expect(accepted[0]).toMatchObject({
      signalIds: [S1, S2],
      plannedFor: '2026-01-13',
      payload: { flags: [], ruleViolations: [], evergreen: false },
    });
  });

  it('drops unknown signal ids and flags the topic', async () => {
    const { accepted } = await review([proposal({ signal_ids: ['s1', 's9', S2] })]);
    expect(accepted[0]?.signalIds).toEqual([S1]);
    expect(accepted[0]?.payload.flags).toEqual([
      {
        code: 'unknown_signal_ids',
        message: `Cited signal ids that were not given, dropped: s9, ${S2}`,
      },
    ]);
  });

  it('rejects a topic citing no known signal unless it is evergreen', async () => {
    const { accepted, rejected } = await review([
      proposal({ title: 'Uncited', signal_ids: [] }),
      proposal({ title: 'Made-up ids', signal_ids: ['s7'] }),
      proposal({ title: 'Evergreen tip', signal_ids: [], evergreen: true }),
    ]);
    expect(rejected).toEqual([
      { title: 'Uncited', reason: 'cites no signal and is not marked evergreen' },
      { title: 'Made-up ids', reason: 'cites only unknown signal ids (s7) and is not evergreen' },
    ]);
    expect(accepted.map((t) => t.title)).toEqual(['Evergreen tip']);
    expect(accepted[0]?.payload).toMatchObject({
      evergreen: true,
      flags: [{ code: 'evergreen' }],
    });
  });

  it('attaches brand-rule violations instead of dropping the topic', async () => {
    const { accepted } = await review([
      proposal({
        title: 'Avoid a plumbing nightmare',
        angle: 'Why Globex Pipes gets it wrong, fully guaranteed.',
      }),
    ]);
    expect(accepted).toHaveLength(1);
    const payload = accepted[0]?.payload;
    expect(payload?.ruleViolations.map((v) => [v.field, v.kind])).toEqual([
      ['title', 'banned_word'],
      ['angle', 'never_mention'],
      ['angle', 'banned_claim'],
    ]);
    expect(payload?.flags.map((f) => f.code)).toEqual(['rule_violations']);
  });

  it('drops platforms the audience is not on', async () => {
    const { accepted } = await review([proposal({ platforms: ['instagram', 'linkedin'] })]);
    expect(accepted[0]?.payload.platforms).toEqual(['instagram']);
    expect(accepted[0]?.payload.flags.map((f) => f.code)).toEqual(['platform_not_for_audience']);
  });

  it('validates the tool output: 5 to 9 topics and a known audience', () => {
    const schema = proposeTopicsSchema(['homeowners']);
    expect(schema.safeParse({ topics: [proposal()] }).success).toBe(false);
    expect(schema.safeParse({ topics: Array(5).fill(proposal()) }).success).toBe(true);
    expect(schema.safeParse({ topics: Array(10).fill(proposal()) }).success).toBe(false);
    expect(
      schema.safeParse({ topics: Array(5).fill(proposal({ audience: 'aliens' })) }).success,
    ).toBe(false);
  });
});
