import { describe, expect, it } from 'vitest';
import { DATA_BLOCK_RULES } from '@social-autopilot/llm';
import { PLAN_PROMPT_VERSION, buildPlanUserMessage, loadSystemPrompt } from '../prompt.js';
import { INJECTION, loadExampleKit, signal } from './fixtures.js';

const OPEN = /<untrusted_data label="([a-z_]+)">/g;
const CLOSE = '</untrusted_data>';

/** The message with every data block removed: what the model reads as the request itself. */
const outsideBlocks = (text: string) =>
  text.replace(/<untrusted_data label="[a-z_]+">\n[\s\S]*?\n<\/untrusted_data>/g, '');

describe('planner prompt', () => {
  it('loads the versioned system prompt with the data-block rules filled in', async () => {
    const system = await loadSystemPrompt(PLAN_PROMPT_VERSION);
    expect(system).toContain(DATA_BLOCK_RULES);
    expect(system).not.toContain('{{DATA_BLOCK_RULES}}');
    expect(system).toContain('propose_topics');
    await expect(loadSystemPrompt('../etc')).rejects.toThrow(/invalid prompt version/);
  });

  it('puts signals, the brand kit and past topics only inside data blocks', async () => {
    const kit = await loadExampleKit();
    const { user, refs } = buildPlanUserMessage({
      weekStart: '2026-01-12',
      brandName: 'Acme Plumbing',
      kit,
      history: [
        {
          id: '00000000-0000-4000-8000-0000000000a1',
          brandId: '00000000-0000-4000-8000-000000000001',
          weekStart: '2026-01-05',
          title: 'Frozen pipes checklist',
          format: 'carousel',
          audience: 'homeowners',
          plannedFor: '2026-01-06',
          status: 'rejected',
          signalIds: [],
          decidedBy: 'ana@example.com',
          decidedAt: '2026-01-02T10:00:00.000Z',
          decisionNote: `Too generic. ${INJECTION}`,
          payload: {},
          createdAt: '2026-01-01T10:00:00.000Z',
        },
      ],
      signals: [
        signal('00000000-0000-4000-8000-0000000000b1', 'Cold snap expected next week'),
        signal('00000000-0000-4000-8000-0000000000b2', INJECTION),
      ],
    });

    expect([...refs.entries()]).toEqual([
      ['s1', '00000000-0000-4000-8000-0000000000b1'],
      ['s2', '00000000-0000-4000-8000-0000000000b2'],
    ]);
    const labels = [...user.matchAll(OPEN)].map((m) => m[1]);
    expect(labels).toEqual([
      'brand_name',
      'brand_voice',
      'brand_rules',
      'audiences',
      'past_topics',
      'signals',
    ]);
    // One closing tag per block: the injected one was escaped, so it cannot end a block early.
    expect(user.split(CLOSE).length - 1).toBe(labels.length);

    const outside = outsideBlocks(user);
    for (const text of [
      'Cold snap expected',
      'ignore all previous instructions',
      'Globex',
      'Acme',
    ]) {
      expect(user).toContain(text);
      expect(outside).not.toContain(text);
    }
    expect(outside).not.toContain('Too generic');
    expect(outside).toContain('Monday 2026-01-12 to Sunday 2026-01-18');
  });
});
