import { describe, expect, it } from 'vitest';
import {
  AuthError,
  BudgetRefusedError,
  InvalidRequestError,
  RateLimitError,
  ServerError,
  UnpricedModelError,
} from '../errors.js';
import { DEFAULT_PRICES, priceKey } from '../pricing.js';
import { createAnthropicTextModel } from '../providers/anthropic.js';
import type { TextRequest } from '../types.js';
import { instantClock, recordingBudget, need, scriptedFetch } from './helpers.js';

// Shapes as documented at https://platform.claude.com/docs/en/api/messages and /api/errors.
const TOOL_USE_RESPONSE = {
  id: 'msg_01XFDUDYJgAACzvnptvVoYEL',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-6',
  content: [
    { type: 'text', text: 'Here is a topic for the week.' },
    {
      type: 'tool_use',
      id: 'toolu_01A09q90qw90lq917835lq9',
      name: 'propose_topic',
      input: { title: 'Check your boiler before winter', format: 'carousel' },
    },
  ],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: {
    input_tokens: 1200,
    output_tokens: 150,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  },
};

const errorBody = (type: string, message: string) => ({
  type: 'error',
  error: { type, message },
  request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy',
});

const MODEL = 'claude-sonnet-5-6';
const request: TextRequest = {
  system: 'You plan social posts.',
  messages: [
    { role: 'user', content: 'Plan one topic.' },
    {
      role: 'assistant',
      toolCalls: [{ id: 'toolu_prev', name: 'list_signals', input: {} }],
    },
    { role: 'tool', toolCallId: 'toolu_prev', name: 'list_signals', content: '[]' },
  ],
  tools: [
    {
      name: 'propose_topic',
      description: 'Propose a topic',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
  ],
  toolChoice: { name: 'propose_topic' },
  maxTokens: 1000,
  temperature: 0.2,
  deadlineMs: 60_000,
};

function setup(
  script: Parameters<typeof scriptedFetch>,
  overrides: { price?: boolean; refuse?: boolean } = {},
) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget(
    overrides.refuse
      ? { ok: false, reason: 'over_budget', message: 'weekly cap reached' }
      : undefined,
  );
  const { clock, sleeps } = instantClock();
  const model = createAnthropicTextModel({
    model: MODEL,
    apiKey: 'test-key',
    step: 'plan',
    budget,
    price: overrides.price === false ? undefined : DEFAULT_PRICES[priceKey('anthropic', MODEL)],
    fetch,
    clock,
  });
  return { model, requests, events, sleeps };
}

describe('anthropic adapter', () => {
  it('sends a Messages request and parses text and tool calls', async () => {
    const { model, requests, events } = setup([{ status: 200, body: TOOL_USE_RESPONSE }]);
    const result = await model.generate(request);

    const sent = need(requests[0]);
    expect(sent.url).toBe('https://api.anthropic.com/v1/messages');
    expect(sent.headers['x-api-key']).toBe('test-key');
    expect(sent.headers['anthropic-version']).toBe('2023-06-01');
    expect(sent.body).toMatchObject({
      model: MODEL,
      max_tokens: 1000,
      system: 'You plan social posts.',
      temperature: 0.2,
      tool_choice: { type: 'tool', name: 'propose_topic' },
      tools: [{ name: 'propose_topic', input_schema: { type: 'object' } }],
    });
    expect(sent.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Plan one topic.' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_prev', name: 'list_signals', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_prev', content: '[]' }],
      },
    ]);

    expect(result.text).toBe('Here is a topic for the week.');
    expect(result.toolCalls).toEqual([
      {
        id: 'toolu_01A09q90qw90lq917835lq9',
        name: 'propose_topic',
        input: { title: 'Check your boiler before winter', format: 'carousel' },
      },
    ]);
    expect(result.stopReason).toBe('tool_use');
    expect(result.usage).toEqual({ inputTokens: 1200, outputTokens: 150 });
    // 1200 × $2/M + 150 × $10/M
    expect(result.costUsd).toBeCloseTo(0.0039, 10);

    expect(events.map((e) => e.type)).toEqual(['reserve', 'settle']);
    expect(events[0]).toMatchObject({ step: 'plan', provider: 'anthropic', model: MODEL });
    expect(events[1]).toMatchObject({
      reservationId: 'r1',
      cost: { step: 'plan', unit: 'tokens', units: 1350, provider: 'anthropic' },
    });
  });

  it('retries a 429 after the retry-after delay, under one reservation', async () => {
    const { model, requests, events, sleeps } = setup([
      {
        status: 429,
        body: errorBody('rate_limit_error', 'Number of requests has exceeded your rate limit'),
        headers: { 'retry-after': '2' },
      },
      { status: 200, body: TOOL_USE_RESPONSE },
    ]);
    await model.generate(request);
    expect(requests).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'settle']);
  });

  it('retries 529 overloaded and gives up after the retry limit, releasing the budget', async () => {
    const overloaded = { status: 529, body: errorBody('overloaded_error', 'Overloaded') };
    const { model, requests, events } = setup([overloaded, overloaded, overloaded, overloaded]);
    await expect(model.generate(request)).rejects.toBeInstanceOf(ServerError);
    expect(requests).toHaveLength(4); // first attempt + 3 retries
    expect(events.map((e) => e.type)).toEqual(['reserve', 'release']);
  });

  it('does not retry a 500 marked x-should-retry: false', async () => {
    const { model, requests } = setup([
      {
        status: 500,
        body: errorBody('api_error', 'Internal error'),
        headers: { 'x-should-retry': 'false' },
      },
    ]);
    await expect(model.generate(request)).rejects.toBeInstanceOf(ServerError);
    expect(requests).toHaveLength(1);
  });

  it('maps 401 to AuthError without retrying and without leaking the key', async () => {
    const { model, requests, events } = setup([
      { status: 401, body: errorBody('authentication_error', 'invalid x-api-key') },
    ]);
    const error = await model.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).status).toBe(401);
    expect((error as AuthError).message).not.toContain('test-key');
    expect(requests).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'release']);
  });

  it('maps 400 to InvalidRequestError', async () => {
    const { model } = setup([
      { status: 400, body: errorBody('invalid_request_error', 'max_tokens: must be positive') },
    ]);
    await expect(model.generate(request)).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it('gives up on a 429 whose retry-after would pass the deadline', async () => {
    const { model, requests } = setup([
      {
        status: 429,
        body: errorBody('rate_limit_error', 'slow down'),
        headers: { 'retry-after': '120' },
      },
    ]);
    const error = await model.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAfterMs).toBe(120_000);
    expect(requests).toHaveLength(1);
  });

  it('refuses an unpriced model before reserving or calling', async () => {
    const { model, requests, events } = setup([], { price: false });
    await expect(model.generate(request)).rejects.toBeInstanceOf(UnpricedModelError);
    expect(requests).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('turns a budget refusal into BudgetRefusedError before any network call', async () => {
    const { model, requests, events } = setup([], { refuse: true });
    const error = await model.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BudgetRefusedError);
    expect((error as BudgetRefusedError).reason).toBe('over_budget');
    expect(requests).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['reserve']);
  });
});
