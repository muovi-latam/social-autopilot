import { describe, expect, it } from 'vitest';
import {
  DeadlineError,
  InvalidResponseError,
  QuotaError,
  RateLimitError,
  ServerError,
} from '../errors.js';
import { systemClock } from '../metered.js';
import { DEFAULT_PRICES, priceKey, type TokenPrice } from '../pricing.js';
import { createOpenAICompatibleTextModel } from '../providers/openaiCompatible.js';
import type { TextRequest } from '../types.js';
import { instantClock, recordingBudget, need, scriptedFetch } from './helpers.js';

// Shapes as documented at https://developers.openai.com/api/reference/resources/chat.
const TOOL_CALLS_RESPONSE = {
  id: 'chatcmpl-B9MHDbslfkBeAs8l4bebGdFOJ6PeG',
  object: 'chat.completion',
  created: 1766500000,
  model: 'gpt-6-luna',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_abc123',
            type: 'function',
            function: { name: 'write_draft', arguments: '{"platform":"linkedin","text":"Hola"}' },
          },
        ],
        refusal: null,
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
};

const MODEL = 'gpt-6-luna';
const request: TextRequest = {
  system: 'You write drafts.',
  messages: [
    { role: 'user', content: 'Write the LinkedIn draft.' },
    {
      role: 'assistant',
      content: 'Looking up the brand voice.',
      toolCalls: [{ id: 'call_1', name: 'get_voice', input: { brand: 'example' } }],
    },
    { role: 'tool', toolCallId: 'call_1', name: 'get_voice', content: 'warm, short' },
  ],
  tools: [
    {
      name: 'write_draft',
      description: 'Return the draft',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
  toolChoice: 'required',
  maxTokens: 800,
  temperature: 0.7,
  deadlineMs: 60_000,
};

function setup(
  script: Parameters<typeof scriptedFetch>,
  options: { baseURL?: string; apiKey?: string; real?: boolean; price?: TokenPrice } = {},
) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget();
  const { clock, sleeps } = instantClock();
  const model = createOpenAICompatibleTextModel({
    model: MODEL,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    step: 'draft',
    budget,
    price: options.price ?? DEFAULT_PRICES[priceKey('openai-compatible', MODEL)],
    fetch,
    clock: options.real ? systemClock : clock,
  });
  return { model, requests, events, sleeps };
}

describe('openai-compatible adapter', () => {
  it('sends Chat Completions with tools and parses string tool arguments', async () => {
    const { model, requests, events } = setup([{ status: 200, body: TOOL_CALLS_RESPONSE }], {
      apiKey: 'test-key',
    });
    const result = await model.generate(request);

    const sent = need(requests[0]);
    expect(sent.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer test-key');
    expect(sent.body).toMatchObject({
      model: MODEL,
      max_completion_tokens: 800,
      temperature: 0.7,
      tool_choice: 'required',
      tools: [{ type: 'function', function: { name: 'write_draft', parameters: {} } }],
    });
    expect(sent.body.messages).toEqual([
      { role: 'system', content: 'You write drafts.' },
      { role: 'user', content: 'Write the LinkedIn draft.' },
      {
        role: 'assistant',
        content: 'Looking up the brand voice.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_voice', arguments: '{"brand":"example"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'warm, short' },
    ]);

    expect(result.text).toBeUndefined();
    expect(result.toolCalls).toEqual([
      { id: 'call_abc123', name: 'write_draft', input: { platform: 'linkedin', text: 'Hola' } },
    ]);
    expect(result.stopReason).toBe('tool_use');
    expect(result.usage).toEqual({ inputTokens: 800, outputTokens: 200 });
    // 800 × $0.10/M + 200 × $0.50/M
    expect(result.costUsd).toBeCloseTo(0.00018, 10);
    expect(events[0]).toMatchObject({ type: 'reserve', step: 'draft' });
  });

  it('works against a keyless local server with max_tokens', async () => {
    const { fetch, requests } = scriptedFetch({
      status: 200,
      body: {
        ...TOOL_CALLS_RESPONSE,
        model: 'llama3.3',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hola' }, finish_reason: 'stop' },
        ],
      },
    });
    const { budget } = recordingBudget();
    const model = createOpenAICompatibleTextModel({
      model: 'llama3.3',
      baseURL: 'http://localhost:11434/v1/',
      maxTokensField: 'max_tokens',
      step: 'draft',
      budget,
      price: {
        kind: 'tokens',
        inputPerMTok: 0,
        outputPerMTok: 0,
        source: 'local',
        checked: '2026-12-23',
      },
      fetch,
    });
    const result = await model.generate(request);
    expect(need(requests[0]).url).toBe('http://localhost:11434/v1/chat/completions');
    expect(need(requests[0]).headers).not.toHaveProperty('authorization');
    expect(need(requests[0]).body.max_tokens).toBe(800);
    expect(need(requests[0]).body).not.toHaveProperty('max_completion_tokens');
    expect(result).toMatchObject({ text: 'Hola', stopReason: 'end', costUsd: 0 });
  });

  it('honours retry-after-ms on a 429', async () => {
    const { model, sleeps, requests } = setup([
      {
        status: 429,
        body: {
          error: { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' },
        },
        headers: { 'retry-after-ms': '1500', 'retry-after': '2' },
      },
      { status: 200, body: TOOL_CALLS_RESPONSE },
    ]);
    await model.generate(request);
    expect(requests).toHaveLength(2);
    expect(sleeps).toEqual([1500]);
  });

  it('does not retry a 429 insufficient_quota', async () => {
    const { model, requests } = setup([
      {
        status: 429,
        body: {
          error: {
            message: 'You exceeded your current quota',
            type: 'insufficient_quota',
            code: 'insufficient_quota',
          },
        },
      },
    ]);
    await expect(model.generate(request)).rejects.toBeInstanceOf(QuotaError);
    expect(requests).toHaveLength(1);
  });

  it('retries a 503 server_is_overloaded', async () => {
    const { model, requests } = setup([
      {
        status: 503,
        body: {
          error: {
            message: 'overloaded',
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
          },
        },
      },
      { status: 200, body: TOOL_CALLS_RESPONSE },
    ]);
    await model.generate(request);
    expect(requests).toHaveLength(2);
  });

  it('settles the cost when tool arguments are not JSON, then throws', async () => {
    const broken = structuredClone(TOOL_CALLS_RESPONSE);
    need(need(broken.choices[0]).message.tool_calls[0]).function.arguments =
      '{"platform": "linkedin"';
    const { model, events } = setup([{ status: 200, body: broken }]);
    await expect(model.generate(request)).rejects.toBeInstanceOf(InvalidResponseError);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'settle']);
    expect(events[1]).toMatchObject({ cost: { units: 1000, usd: 0.00018 } });
  });

  it('aborts at the deadline and releases the reservation', async () => {
    const hang = (signal: AbortSignal) =>
      new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    const { model, events } = setup([hang], { real: true });
    const error = await model.generate({ ...request, deadlineMs: 20 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'release']);
  });

  it('treats a network failure as a retryable server error', async () => {
    const down = () => Promise.reject(new TypeError('fetch failed'));
    const { model, requests } = setup([down, down, down, down]);
    const error = await model.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect(requests).toHaveLength(4);
    expect(error).not.toBeInstanceOf(RateLimitError);
  });
});
