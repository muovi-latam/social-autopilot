import { describe, expect, it } from 'vitest';
import { InvalidResponseError, QuotaError, RateLimitError } from '../errors.js';
import { DEFAULT_PRICES, priceKey } from '../pricing.js';
import { createGoogleImageModel, createGoogleTextModel } from '../providers/google.js';
import type { TextRequest } from '../types.js';
import { instantClock, recordingBudget, need, scriptedFetch } from './helpers.js';

// Shapes as documented at https://aistudio.google.com/api-reference/generate-content.
const FUNCTION_CALL_RESPONSE = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'fc_8f2a',
              name: 'score_draft',
              args: { score: 7, issues: ['hook too long'] },
            },
          },
        ],
      },
      finishReason: 'STOP',
      index: 0,
    },
  ],
  usageMetadata: {
    promptTokenCount: 900,
    candidatesTokenCount: 40,
    thoughtsTokenCount: 60,
    totalTokenCount: 1000,
  },
  modelVersion: 'gemini-3.1-flash-lite',
  responseId: 'mAitaJ2yLqGpz7IP',
};

const TEXT_MODEL = 'gemini-3.1-flash-lite';
const IMAGE_MODEL = 'gemini-nano-banana-3';

const request: TextRequest = {
  system: 'You check drafts.',
  messages: [
    { role: 'user', content: 'Score this draft.' },
    { role: 'assistant', toolCalls: [{ id: 'fc_1', name: 'get_rules', input: {} }] },
    { role: 'tool', toolCallId: 'fc_1', name: 'get_rules', content: 'no prices' },
  ],
  tools: [
    {
      name: 'score_draft',
      description: 'Score a draft',
      inputSchema: { type: 'object', properties: { score: { type: 'number' } } },
    },
  ],
  toolChoice: 'required',
  maxTokens: 500,
  deadlineMs: 60_000,
};

function setup(script: Parameters<typeof scriptedFetch>, kind: 'text' | 'image' = 'text') {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget();
  const { clock, sleeps } = instantClock();
  const model = kind === 'text' ? TEXT_MODEL : IMAGE_MODEL;
  const options = {
    model,
    apiKey: 'test-key',
    step: kind === 'text' ? ('check' as const) : ('image' as const),
    budget,
    price: DEFAULT_PRICES[priceKey('google', model)],
    fetch,
    clock,
  };
  return {
    text: kind === 'text' ? createGoogleTextModel(options) : undefined,
    image: kind === 'image' ? createGoogleImageModel(options) : undefined,
    requests,
    events,
    sleeps,
  };
}

describe('google text adapter', () => {
  it('sends generateContent with function declarations and parses the function call', async () => {
    const { text, requests, events } = setup([{ status: 200, body: FUNCTION_CALL_RESPONSE }]);
    const result = await need(text).generate(request);

    const sent = need(requests[0]);
    expect(sent.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
    );
    expect(sent.headers['x-goog-api-key']).toBe('test-key');
    expect(sent.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'You check drafts.' }] },
      tools: [{ functionDeclarations: [{ name: 'score_draft', parametersJsonSchema: {} }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY' } },
      generationConfig: { maxOutputTokens: 500 },
    });
    expect(sent.body.generationConfig).not.toHaveProperty('temperature');
    expect(sent.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Score this draft.' }] },
      { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'get_rules', args: {} } }] },
      {
        role: 'user',
        parts: [
          {
            functionResponse: { id: 'fc_1', name: 'get_rules', response: { result: 'no prices' } },
          },
        ],
      },
    ]);

    expect(result.toolCalls).toEqual([
      { id: 'fc_8f2a', name: 'score_draft', input: { score: 7, issues: ['hook too long'] } },
    ]);
    expect(result.stopReason).toBe('tool_use');
    // Thinking tokens count as output.
    expect(result.usage).toEqual({ inputTokens: 900, outputTokens: 100 });
    expect(result.model).toBe('gemini-3.1-flash-lite');
    expect(events.map((e) => e.type)).toEqual(['reserve', 'settle']);
    expect(events[0]).toMatchObject({ step: 'check' });
  });

  it('maps a named tool choice to ANY with allowedFunctionNames', async () => {
    const { text, requests } = setup([{ status: 200, body: FUNCTION_CALL_RESPONSE }]);
    await need(text).generate({ ...request, toolChoice: { name: 'score_draft' } });
    expect(need(requests[0]).body.toolConfig).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['score_draft'] },
    });
  });

  it('retries 429 RESOURCE_EXHAUSTED and 503 UNAVAILABLE with backoff', async () => {
    const { text, requests, sleeps } = setup([
      {
        status: 429,
        body: { error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } },
      },
      {
        status: 503,
        body: { error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } },
      },
      { status: 200, body: FUNCTION_CALL_RESPONSE },
    ]);
    await need(text).generate(request);
    expect(requests).toHaveLength(3);
    // No retry-after: equal-jitter backoff, 500 ms then 1000 ms ceilings, random = 0.5.
    expect(sleeps).toEqual([375, 750]);
  });

  it('maps 402 (prepaid credit used up) to QuotaError without retrying', async () => {
    const { text, requests, events } = setup([
      { status: 402, body: { error: { code: 402, message: 'Prepay credits depleted' } } },
    ]);
    await expect(need(text).generate(request)).rejects.toBeInstanceOf(QuotaError);
    expect(requests).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'release']);
  });

  it('reports a blocked prompt as filtered, with no text', async () => {
    const { text } = setup([
      {
        status: 200,
        body: {
          promptFeedback: { blockReason: 'SAFETY' },
          usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 },
        },
      },
    ]);
    const result = await need(text).generate(request);
    expect(result.stopReason).toBe('filtered');
    expect(result.text).toBeUndefined();
  });
});

const IMAGE_RESPONSE = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [
          { text: 'Here is the image.' },
          { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' } },
        ],
      },
      finishReason: 'STOP',
    },
  ],
  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 1290, totalTokenCount: 1310 },
  modelVersion: IMAGE_MODEL,
};

describe('google image adapter', () => {
  it('makes one reserved call per image under the render step', async () => {
    const { image, requests, events } = setup(
      [
        { status: 200, body: IMAGE_RESPONSE },
        { status: 200, body: IMAGE_RESPONSE },
      ],
      'image',
    );
    const result = await need(image).generate({
      prompt: 'A plumber checking a boiler, flat illustration',
      size: { aspectRatio: '4:5', resolution: '2K' },
      n: 2,
      referenceImages: [{ mimeType: 'image/png', data: 'cmVm' }],
      deadlineMs: 60_000,
    });

    expect(requests).toHaveLength(2);
    expect(need(requests[0]).body).toEqual({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'A plumber checking a boiler, flat illustration' },
            { inlineData: { mimeType: 'image/png', data: 'cmVm' } },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: '4:5', imageSize: '2K' },
      },
    });
    expect(result.images).toHaveLength(2);
    expect(result.images[0]).toEqual({ mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' });
    expect(result.costUsd).toBeCloseTo(2 * 0.0504, 10);
    expect(events.map((e) => e.type)).toEqual(['reserve', 'settle', 'reserve', 'settle']);
    expect(events[0]).toMatchObject({ step: 'render', estimateUsd: 0.0504 });
    expect(events[1]).toMatchObject({ cost: { unit: 'images', units: 1, usd: 0.0504 } });
  });

  it('treats a response without an image as a failure and releases the reservation', async () => {
    const { image, events } = setup(
      [
        {
          status: 200,
          body: { candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }] },
        },
      ],
      'image',
    );
    const error = await need(image)
      .generate({ prompt: 'x', size: { aspectRatio: '1:1' }, n: 1, deadlineMs: 60_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidResponseError);
    expect((error as Error).message).toContain('IMAGE_SAFETY');
    expect(events.map((e) => e.type)).toEqual(['reserve', 'release']);
  });

  it('keeps the rate-limit error type when retries run out', async () => {
    const limited = {
      status: 429,
      body: { error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } },
      headers: { 'retry-after': '1' },
    };
    const { image } = setup([limited, limited, limited, limited], 'image');
    await expect(
      need(image).generate({ prompt: 'x', size: { aspectRatio: '1:1' }, n: 1, deadlineMs: 60_000 }),
    ).rejects.toBeInstanceOf(RateLimitError);
  });
});
