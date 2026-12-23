import { describe, expect, it } from 'vitest';
import type { Topic } from '@social-autopilot/core';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { loadPlatformLimits } from '../platformLimits.js';
import type { DraftPromptInput } from '../prompt.js';
import { buildDraftUserMessage, loadDraftSystemPrompt } from '../prompt.js';

const kit = await loadExampleKit();
const limits = await loadPlatformLimits();
const topic: Topic = {
  id: '00000000-0000-4000-8000-000000000001',
  brandId: '00000000-0000-4000-8000-000000000002',
  weekStart: '2026-01-12',
  title: 'Frozen outdoor hose bibs',
  format: 'carousel',
  audience: 'homeowners',
  plannedFor: '2026-01-13',
  status: 'approved',
  signalIds: [],
  payload: { angle: 'Disconnect the hose.', platforms: ['instagram'], whyNow: 'Cold snap.' },
} as unknown as Topic;

const input = (over: Partial<DraftPromptInput> = {}): DraftPromptInput => ({
  brandName: 'Acme Plumbing',
  kit,
  topic,
  audience: null,
  platform: 'instagram',
  format: 'carousel',
  signals: [],
  limits,
  media: {
    generate: false,
    library: [
      { kind: 'image', tags: ['leak', 'pipe', 'kitchen'], alt: null },
      { kind: 'image', tags: ['water heater', 'winter'], alt: 'A water heater' },
    ],
    libraryTotal: 2,
  },
  ...over,
});

describe('the draft prompt and the media steps', () => {
  it('with generation off: library or none, no AI claim, and the library in a data block', () => {
    const text = buildDraftUserMessage(input());
    expect(text).toContain('AI generation is OFF');
    expect(text).toContain('Use `library` with a `query`, or `none`');
    expect(text).toContain('never write an AI disclosure');
    const block = /<untrusted_data label="library">([\s\S]*?)<\/untrusted_data>/.exec(text)?.[1];
    expect(block).toContain('"pipe"');
    expect(block).toContain('"water heater"');
    expect(text).toContain('holds 2 usable item(s)');
  });

  it('with generation on: generate is a fallback; an empty library is said so', () => {
    const text = buildDraftUserMessage(
      input({ media: { generate: true, library: [], libraryTotal: 0 } }),
    );
    expect(text).not.toContain('AI generation is OFF');
    expect(text).toContain('`generate` (an AI picture, a fallback)');
    expect(text).toContain('library is empty');
    expect(text).not.toContain('label="library"');
  });

  it('says how many items exist when only the newest are listed', () => {
    const text = buildDraftUserMessage(
      input({
        media: { generate: false, library: input().media.library, libraryTotal: 75 },
      }),
    );
    expect(text).toContain('holds 75 usable item(s); the `library` block lists the newest 2');
  });

  it('the system prompt keeps the disclosure rule and adds the reverse', async () => {
    const system = await loadDraftSystemPrompt('instagram');
    expect(system).toContain("the text must contain the brand's\n   required disclosure");
    expect(system).toContain('never write that disclosure or say anything was made with AI');
  });
});
