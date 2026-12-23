import { describe, expect, it } from 'vitest';
import { ContentPolicyError, InvalidRequestError, MediaDownloadError } from '../errors.js';
import { DEFAULT_PRICES, type PriceEntry, priceKey } from '../pricing.js';
import { createFalImageModel } from '../providers/fal.js';
import { createOpenAIImageModel } from '../providers/openaiImages.js';
import { createReplicateImageModel } from '../providers/replicate.js';
import type { ImageRequest } from '../types.js';
import {
  eventTypes,
  fakeBytes,
  instantClock,
  need,
  recordingBudget,
  scriptedFetch,
} from './helpers.js';

const request: ImageRequest = {
  prompt: 'A plumber fixing a kitchen sink, warm light',
  size: { aspectRatio: '1:1' },
  n: 1,
  deadlineMs: 120_000,
};
const PNG_B64 = Buffer.from(fakeBytes(64)).toString('base64');
const AGG_PRICE: PriceEntry = {
  kind: 'image',
  perImage: { '*': 0.03 },
  source: 'https://example.test/price',
  checked: '2026-12-23',
};

function common(script: Parameters<typeof scriptedFetch>) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget();
  const { clock, sleeps } = instantClock();
  return { fetch, requests, budget, events, clock, sleeps };
}

describe('OpenAI images', () => {
  const MODEL = 'gpt-image-2';
  // Shape from https://developers.openai.com/api/reference/resources/images/methods/generate
  const OK = {
    created: 1766500000,
    data: [{ b64_json: PNG_B64 }],
    output_format: 'png',
    quality: 'medium',
    size: '1024x1024',
    usage: {
      input_tokens: 40,
      input_tokens_details: { text_tokens: 40, image_tokens: 0 },
      output_tokens: 1056,
      total_tokens: 1096,
    },
  };
  const setup = (script: Parameters<typeof scriptedFetch>) => {
    const t = common(script);
    const model = createOpenAIImageModel({
      model: MODEL,
      apiKey: 'test-key',
      step: 'image',
      budget: t.budget,
      price: need(DEFAULT_PRICES[priceKey('openai', MODEL)]),
      fetch: t.fetch,
      clock: t.clock,
    });
    return { ...t, model };
  };

  it('generates, sends the documented request, and settles the token cost', async () => {
    const t = setup([{ status: 200, body: OK }]);
    const result = await t.model.generate(request);
    const sent = need(t.requests[0]);
    expect(sent.url).toBe('https://api.openai.com/v1/images/generations');
    expect(sent.headers.authorization).toBe('Bearer test-key');
    expect(sent.body).toEqual({
      model: MODEL,
      prompt: request.prompt,
      n: 1,
      size: '1024x1024',
      quality: 'medium',
    });
    expect(result.images[0]).toMatchObject({ mimeType: 'image/png', width: 1024, height: 1024 });
    expect(result.label).toEqual({ aiGenerated: true, provider: 'openai', model: MODEL });
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
    const reserve = t.events[0] as { estimateUsd: number };
    const settle = t.events[1] as { cost: { usd: number } };
    expect(settle.cost.usd).toBeGreaterThan(0);
    expect(reserve.estimateUsd).toBeGreaterThanOrEqual(settle.cost.usd);
  });

  it('maps moderation_blocked to ContentPolicyError, never retried, released', async () => {
    const t = setup([
      {
        status: 400,
        body: {
          error: {
            message: 'Your request was rejected by the safety system.',
            type: 'image_generation_user_error',
            param: null,
            code: 'moderation_blocked',
          },
        },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(t.requests).toHaveLength(1);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429 after retry-after, then settles once', async () => {
    const t = setup([
      {
        status: 429,
        body: {
          error: { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' },
        },
        headers: { 'retry-after': '2' },
      },
      { status: 200, body: OK },
    ]);
    await t.model.generate(request);
    expect(t.requests).toHaveLength(2);
    expect(t.sleeps).toEqual([2000]);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('refuses reference images before any spend', async () => {
    const t = setup([]);
    await expect(
      t.model.generate({ ...request, referenceImages: [{ mimeType: 'image/png', data: PNG_B64 }] }),
    ).rejects.toBeInstanceOf(InvalidRequestError);
    expect(t.events).toEqual([]);
  });
});

describe('fal.ai images (queue)', () => {
  const MODEL = 'fal-ai/flux/dev';
  const Q = 'https://queue.fal.run/fal-ai/flux';
  // Shapes from https://fal.ai/docs/model-endpoints/queue
  const SUBMITTED = {
    request_id: 'req-1',
    response_url: `${Q}/requests/req-1`,
    status_url: `${Q}/requests/req-1/status`,
    cancel_url: `${Q}/requests/req-1/cancel`,
  };
  const setup = (script: Parameters<typeof scriptedFetch>) => {
    const t = common(script);
    const model = createFalImageModel({
      model: MODEL,
      apiKey: 'fal-test',
      step: 'image',
      budget: t.budget,
      price: AGG_PRICE,
      fetch: t.fetch,
      clock: t.clock,
    });
    return { ...t, model };
  };

  it('submits, polls until COMPLETED, fetches the result and downloads from fal.media', async () => {
    const t = setup([
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE' } },
      { status: 200, body: { status: 'IN_PROGRESS' } },
      { status: 200, body: { status: 'COMPLETED' } },
      {
        status: 200,
        body: {
          images: [
            {
              url: 'https://v3.fal.media/files/x/out.png',
              width: 1024,
              height: 1024,
              content_type: 'image/png',
            },
          ],
          seed: 42,
        },
      },
      { status: 200, body: fakeBytes(64), headers: { 'content-type': 'image/png' } },
    ]);
    const result = await t.model.generate(request);
    expect(need(t.requests[0]).url).toBe(`https://queue.fal.run/${MODEL}`);
    expect(need(t.requests[0]).headers.authorization).toBe('Key fal-test');
    expect(need(t.requests[0]).body).toMatchObject({ prompt: request.prompt });
    expect(need(t.requests[1]).url).toBe(SUBMITTED.status_url);
    expect(need(t.requests[3]).url).toBe(SUBMITTED.response_url);
    // fal's key never goes to the media host.
    expect(need(t.requests[4]).headers.authorization).toBeUndefined();
    expect(result.images[0]).toMatchObject({
      mimeType: 'image/png',
      width: 1024,
      sourceUrl: 'https://v3.fal.media/files/x/out.png',
    });
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
    expect((t.events[1] as { cost: { usd: number; unit: string } }).cost).toMatchObject({
      usd: 0.03,
      unit: 'images',
    });
  });

  it('maps a 422 content_policy_violation to ContentPolicyError and releases', async () => {
    const t = setup([
      {
        status: 422,
        body: {
          detail: [
            {
              loc: ['body', 'prompt'],
              msg: 'The content was flagged by the safety checker.',
              type: 'content_policy_violation',
            },
          ],
        },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429 on submit', async () => {
    const t = setup([
      { status: 429, body: { detail: 'Too many requests' } },
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE' } },
      { status: 200, body: { status: 'COMPLETED' } },
      { status: 200, body: { images: [{ url: 'https://fal.media/files/y.png' }] } },
      { status: 200, body: fakeBytes(8), headers: { 'content-type': 'image/png' } },
    ]);
    await t.model.generate(request);
    expect(t.requests.filter((r) => r.url === `https://queue.fal.run/${MODEL}`)).toHaveLength(2);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('refuses a result URL on a host fal does not serve media from, cost already settled', async () => {
    const t = setup([
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE' } },
      { status: 200, body: { status: 'COMPLETED' } },
      { status: 200, body: { images: [{ url: 'https://attacker.example.test/x.png' }] } },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(MediaDownloadError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('refuses queue URLs that are not on the queue host', async () => {
    const t = setup([
      { status: 200, body: { ...SUBMITTED, status_url: 'https://elsewhere.test/status' } },
    ]);
    await expect(t.model.generate(request)).rejects.toThrow(/queue/);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });
});

describe('Replicate images (predictions)', () => {
  const MODEL = 'black-forest-labs/flux-schnell';
  // Shapes from https://replicate.com/docs/reference/http
  const prediction = (status: string, extra: Record<string, unknown> = {}) => ({
    id: 'p-1',
    model: MODEL,
    version: 'dp-1',
    input: { prompt: request.prompt },
    logs: '',
    output: null,
    error: null,
    status,
    created_at: '2026-12-23T10:00:00.000Z',
    urls: {
      get: 'https://api.replicate.com/v1/predictions/p-1',
      cancel: 'https://api.replicate.com/v1/predictions/p-1/cancel',
    },
    ...extra,
  });
  const setup = (script: Parameters<typeof scriptedFetch>) => {
    const t = common(script);
    const model = createReplicateImageModel({
      model: MODEL,
      apiKey: 'r8_test',
      step: 'image',
      budget: t.budget,
      price: AGG_PRICE,
      fetch: t.fetch,
      clock: t.clock,
    });
    return { ...t, model };
  };

  it('creates a prediction on the model endpoint, polls, and downloads from replicate.delivery', async () => {
    const t = setup([
      { status: 201, body: prediction('starting') },
      { status: 200, body: prediction('processing') },
      {
        status: 200,
        body: prediction('succeeded', { output: ['https://replicate.delivery/xezq/out-0.webp'] }),
      },
      { status: 200, body: fakeBytes(32), headers: { 'content-type': 'image/webp' } },
    ]);
    const result = await t.model.generate(request);
    const create = need(t.requests[0]);
    expect(create.url).toBe(`https://api.replicate.com/v1/models/${MODEL}/predictions`);
    expect(create.headers.authorization).toBe('Bearer r8_test');
    expect(create.headers['cancel-after']).toMatch(/^\d+s$/);
    expect(create.body).toEqual({ input: { prompt: request.prompt, aspect_ratio: '1:1' } });
    expect(need(t.requests[1]).url).toBe('https://api.replicate.com/v1/predictions/p-1');
    expect(result.images[0]).toMatchObject({ mimeType: 'image/webp' });
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('maps an NSFW failure to ContentPolicyError and releases', async () => {
    const t = setup([
      { status: 201, body: prediction('starting') },
      {
        status: 200,
        body: prediction('failed', {
          error: 'NSFW content detected. Try running it again, or try a different prompt.',
        }),
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429 on create', async () => {
    const t = setup([
      {
        status: 429,
        body: { title: 'Request was throttled', detail: 'Request was throttled.', status: 429 },
        headers: { 'retry-after': '1' },
      },
      {
        status: 201,
        body: prediction('succeeded', { output: 'https://replicate.delivery/a.png' }),
      },
      { status: 200, body: fakeBytes(8), headers: { 'content-type': 'image/png' } },
    ]);
    await t.model.generate(request);
    expect(t.sleeps[0]).toBe(1000);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });
});
