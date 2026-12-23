import type { TextModel, TextRequest, TextResult } from '@social-autopilot/llm';

/** A scripted TextModel: no network, no cost. Records every request it gets. */
export function stubModel(...script: (TextResult | Error)[]) {
  const requests: TextRequest[] = [];
  const model: TextModel = {
    provider: 'anthropic',
    model: 'stub-model',
    async generate(request) {
      requests.push(structuredClone(request));
      const next = script.shift();
      if (!next) throw new Error(`stubModel: unexpected call #${requests.length}`);
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { model, requests };
}

export const toolCallResult = (input: unknown, name = 'propose_topics'): TextResult => ({
  toolCalls: [{ id: 'call_1', name, input: input as Record<string, unknown> }],
  usage: { inputTokens: 1000, outputTokens: 400 },
  model: 'stub-model',
  stopReason: 'tool_use',
  providerStopReason: 'tool_use',
  costUsd: 0,
});

export interface TopicProposal {
  title: string;
  angle: string;
  format: 'image' | 'carousel' | 'video' | 'text';
  audience: string;
  platforms: string[];
  day: string;
  signal_ids: string[];
  evergreen: boolean;
  why_now: string;
}

/** Five valid proposals citing `s1`, fictional brand. */
export function proposals(overrides: Partial<TopicProposal>[] = []): { topics: TopicProposal[] } {
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
  const topics = days.map((day, i): TopicProposal => ({
    title: `Winter tip ${i + 1}`,
    angle: 'One check before the cold snap, and when to call a plumber.',
    format: i % 2 === 0 ? 'carousel' : 'image',
    audience: 'homeowners',
    platforms: ['instagram'],
    day,
    signal_ids: ['s1'],
    evergreen: false,
    why_now: 'A cold snap is forecast (s1).',
    ...overrides[i],
  }));
  return { topics };
}

/** Narrows away undefined, failing the test when the value is missing. */
export function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('expected a value');
  return value;
}
