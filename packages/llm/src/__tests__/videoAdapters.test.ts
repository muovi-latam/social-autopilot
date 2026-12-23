import { describe, expect, it } from 'vitest';
import {
  BudgetRefusedError,
  ContentPolicyError,
  DeadlineError,
  InvalidRequestError,
  QuotaError,
  ServerError,
} from '../errors.js';
import { DEFAULT_PRICES, type PriceEntry, priceKey } from '../pricing.js';
import { createFalVideoModel } from '../providers/fal.js';
import { createGoogleVideoModel } from '../providers/googleMedia.js';
import { createReplicateVideoModel } from '../providers/replicate.js';
import { createRunwayVideoModel } from '../providers/runway.js';
import type { VideoGenerator, VideoRequest } from '../types.js';
import {
  type BudgetEvent,
  eventTypes,
  fakeBytes,
  instantClock,
  need,
  recordingBudget,
  scriptedFetch,
} from './helpers.js';

const request: VideoRequest = {
  prompt: 'Slow pan over a freshly painted living room',
  durationSeconds: 5,
  aspectRatio: '9:16',
  resolution: '720p',
  deadlineMs: 600_000,
};
const MP4_B64 = Buffer.from(fakeBytes(128)).toString('base64');
const PER_SECOND: PriceEntry = {
  kind: 'video',
  perSecond: { '*': 0.1 },
  source: 'https://example.test/price',
  checked: '2026-12-23',
};

type Factory = (o: {
  budget: ReturnType<typeof recordingBudget>['budget'];
  fetch: ReturnType<typeof scriptedFetch>['fetch'];
  clock: ReturnType<typeof instantClock>['clock'];
}) => VideoGenerator;

function setup(factory: Factory, script: Parameters<typeof scriptedFetch>, refuse = false) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget(
    refuse ? { ok: false, reason: 'over_budget', message: 'over the monthly cap' } : undefined,
  );
  const { clock, sleeps } = instantClock();
  return { model: factory({ budget, fetch, clock }), requests, events, sleeps, clock };
}

const settled = (events: BudgetEvent[]) =>
  (events.find((e) => e.type === 'settle') as Extract<BudgetEvent, { type: 'settle' }>).cost;

// ---------- Google: Gemini Omni Flash through the Interactions API ----------
describe('Google video (Gemini Omni Flash, background interaction)', () => {
  const MODEL = 'gemini-omni-1.2-flash';
  const BASE = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const google: Factory = (o) =>
    createGoogleVideoModel({
      model: MODEL,
      apiKey: 'g-test',
      step: 'video',
      price: need(DEFAULT_PRICES[priceKey('google', MODEL)]),
      ...o,
    });
  // Shapes from https://aistudio.google.com/docs/omni and the get-interaction reference.
  const running = { id: 'v1_abc', status: 'in_progress', model: MODEL, object: 'interaction' };
  const completed = {
    ...running,
    status: 'completed',
    steps: [
      { type: 'user_input', content: [{ type: 'text', text: request.prompt }] },
      { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: MP4_B64 }] },
    ],
    usage: { total_output_tokens: 1000 },
  };

  it('pending → done: sends the documented body, settles the per-second price', async () => {
    const t = setup(google, [
      { status: 200, body: running },
      { status: 200, body: running },
      { status: 200, body: completed },
    ]);
    const video = await t.model.generate(request);
    const create = need(t.requests[0]);
    expect(create.url).toBe(BASE);
    expect(create.headers['x-goog-api-key']).toBe('g-test');
    expect(create.body).toEqual({
      model: MODEL,
      input: request.prompt,
      response_format: { type: 'video', aspect_ratio: '9:16', duration: '5s', resolution: '720p' },
      background: true,
      store: true,
    });
    expect(need(t.requests[1]).url).toBe(`${BASE}/v1_abc`);
    expect(need(t.requests[1]).method).toBe('GET');
    expect(video.videos[0]).toMatchObject({ mimeType: 'video/mp4', durationSeconds: 5 });
    expect(video.label).toEqual({ aiGenerated: true, provider: 'google', model: MODEL });
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
    expect(settled(t.events)).toMatchObject({ units: 5, unit: 'seconds', usd: 0.375 });
    expect(t.sleeps).toEqual([5000]);
  });

  it('pending → failed with a blocked code: ContentPolicyError, released', async () => {
    const t = setup(google, [
      { status: 200, body: running },
      {
        status: 200,
        body: { ...running, status: 'failed', errors: [{ code: 'safety', message: 'Blocked.' }] },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('maps a background quota failure to QuotaError', async () => {
    const t = setup(google, [
      { status: 200, body: running },
      {
        status: 200,
        body: { ...running, status: 'failed', errors: [{ code: 'quota_exceeded', message: 'x' }] },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(QuotaError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('times out at the deadline: cancels and releases', async () => {
    const pending = Array.from({ length: 4 }, () => ({ status: 200, body: running }));
    const t = setup(google, [
      { status: 200, body: running },
      ...pending,
      { status: 200, body: { ...running, status: 'cancelled' } },
    ]);
    const error = await t.model
      .generate({ ...request, deadlineMs: 20_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    const cancel = need(t.requests.at(-1));
    expect(cancel.url).toBe(`${BASE}/v1_abc/cancel`);
    expect(cancel.method).toBe('POST');
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429 on create', async () => {
    const t = setup(google, [
      {
        status: 429,
        body: { error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } },
      },
      { status: 200, body: completed },
    ]);
    await t.model.generate(request);
    expect(t.requests).toHaveLength(2);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('refuses what the model cannot make before reserving', async () => {
    const t = setup(google, []);
    await expect(t.model.submit({ ...request, aspectRatio: '1:1' })).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    await expect(t.model.submit({ ...request, durationSeconds: 20 })).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    expect(t.events).toEqual([]);
  });

  it('a budget refusal stops the submit with no call', async () => {
    const t = setup(google, [], true);
    await expect(t.model.submit(request)).rejects.toBeInstanceOf(BudgetRefusedError);
    expect(t.requests).toEqual([]);
  });

  it('a stored job can be polled step by step, and settles only once', async () => {
    const t = setup(google, [
      { status: 200, body: running },
      { status: 200, body: running },
      { status: 200, body: completed },
    ]);
    const job = await t.model.submit(request);
    // The job is plain JSON: a worker can store it and poll later.
    const stored = JSON.parse(JSON.stringify(job)) as typeof job;
    expect(await t.model.poll(stored)).toEqual({ status: 'pending' });
    const done = await t.model.poll(stored);
    expect(done.status).toBe('done');
    await t.model.release(stored);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });
});

// ---------- fal.ai video ----------
describe('fal.ai video (queue)', () => {
  const MODEL = 'fal-ai/example-video/text-to-video';
  const Q = 'https://queue.fal.run/fal-ai/example-video';
  const fal: Factory = (o) =>
    createFalVideoModel({
      model: MODEL,
      apiKey: 'fal-test',
      step: 'video',
      price: PER_SECOND,
      ...o,
    });
  const SUBMITTED = {
    request_id: 'req-v',
    response_url: `${Q}/requests/req-v`,
    status_url: `${Q}/requests/req-v/status`,
    cancel_url: `${Q}/requests/req-v/cancel`,
  };

  it('pending → done downloads the video from fal.media', async () => {
    const t = setup(fal, [
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE', queue_position: 2 } },
      { status: 200, body: { status: 'IN_PROGRESS' } },
      { status: 200, body: { status: 'COMPLETED' } },
      {
        status: 200,
        body: { video: { url: 'https://v3.fal.media/files/v/out.mp4', content_type: 'video/mp4' } },
      },
      { status: 200, body: fakeBytes(128), headers: { 'content-type': 'video/mp4' } },
    ]);
    const video = await t.model.generate(request);
    expect(need(t.requests[0]).body).toMatchObject({
      prompt: request.prompt,
      aspect_ratio: '9:16',
      duration: 5,
    });
    expect(video.videos[0]).toMatchObject({ mimeType: 'video/mp4' });
    expect(settled(t.events)).toMatchObject({ usd: 0.5, unit: 'seconds' });
  });

  it('pending → failed: a COMPLETED status with an error releases', async () => {
    const t = setup(fal, [
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE' } },
      {
        status: 200,
        body: { status: 'COMPLETED', error: 'Internal error', error_type: 'internal_error' },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ServerError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('times out: cancels with PUT on the cancel URL, releases', async () => {
    const t = setup(fal, [
      { status: 200, body: { ...SUBMITTED, status: 'IN_QUEUE' } },
      { status: 200, body: { status: 'IN_PROGRESS' } },
      { status: 200, body: { status: 'IN_PROGRESS' } },
      { status: 202, body: { status: 'CANCELLATION_REQUESTED' } },
    ]);
    const error = await t.model
      .generate({ ...request, deadlineMs: 10_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    expect(need(t.requests.at(-1))).toMatchObject({ url: SUBMITTED.cancel_url, method: 'PUT' });
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });
});

// ---------- Replicate video ----------
describe('Replicate video (predictions)', () => {
  const MODEL = 'example-owner/example-video';
  const replicate: Factory = (o) =>
    createReplicateVideoModel({
      model: MODEL,
      apiKey: 'r8_test',
      step: 'video',
      price: PER_SECOND,
      ...o,
    });
  const p = (status: string, extra: Record<string, unknown> = {}) => ({
    id: 'pv-1',
    status,
    output: null,
    error: null,
    urls: { get: 'https://api.replicate.com/v1/predictions/pv-1' },
    ...extra,
  });

  it('pending → done', async () => {
    const t = setup(replicate, [
      { status: 201, body: p('starting') },
      { status: 200, body: p('processing') },
      { status: 200, body: p('succeeded', { output: 'https://replicate.delivery/xezq/v.mp4' }) },
      { status: 200, body: fakeBytes(64), headers: { 'content-type': 'video/mp4' } },
    ]);
    const video = await t.model.generate(request);
    expect(need(t.requests[0]).body).toEqual({
      input: { prompt: request.prompt, aspect_ratio: '9:16', duration: 5 },
    });
    // Replicate's file URLs need the token; it goes only to replicate.delivery.
    expect(need(t.requests[3]).headers.authorization).toBe('Bearer r8_test');
    expect(video.videos[0]?.mimeType).toBe('video/mp4');
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('pending → failed releases', async () => {
    const t = setup(replicate, [
      { status: 201, body: p('starting') },
      { status: 200, body: p('failed', { error: 'CUDA out of memory' }) },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ServerError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('times out: cancels the prediction, releases', async () => {
    const t = setup(replicate, [
      { status: 201, body: p('starting') },
      { status: 200, body: p('processing') },
      { status: 200, body: p('processing') },
      { status: 200, body: p('canceled') },
    ]);
    const error = await t.model
      .generate({ ...request, deadlineMs: 10_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    expect(need(t.requests.at(-1))).toMatchObject({
      url: 'https://api.replicate.com/v1/predictions/pv-1/cancel',
      method: 'POST',
    });
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });
});

// ---------- Runway ----------
describe('Runway video (tasks)', () => {
  const MODEL = 'gen4.5';
  const runway: Factory = (o) =>
    createRunwayVideoModel({
      model: MODEL,
      apiKey: 'rw-test',
      step: 'video',
      price: need(DEFAULT_PRICES[priceKey('runway', MODEL)]),
      ...o,
    });
  // Shapes from https://docs.dev.runwayml.com/api and /errors/task-failures
  const task = (status: string, extra: Record<string, unknown> = {}) => ({
    id: '17f20503-6c24-4c16-946b-35dbbce2af2f',
    status,
    createdAt: '2026-12-23T10:00:00.000Z',
    ...extra,
  });

  it('pending → done: text_to_video with version header, settles cost.credits', async () => {
    const t = setup(runway, [
      { status: 200, body: { id: '17f20503-6c24-4c16-946b-35dbbce2af2f' } },
      { status: 200, body: task('PENDING') },
      { status: 200, body: task('RUNNING', { progress: 0.5 }) },
      {
        status: 200,
        body: task('SUCCEEDED', {
          output: ['https://dnznrvs05pmza.cloudfront.net/out.mp4?_jwt=x'],
          cost: { credits: 60 },
        }),
      },
      { status: 200, body: fakeBytes(64), headers: { 'content-type': 'video/mp4' } },
    ]);
    const video = await t.model.generate(request);
    const create = need(t.requests[0]);
    expect(create.url).toBe('https://api.dev.runwayml.com/v1/text_to_video');
    expect(create.headers['x-runway-version']).toBe('2024-11-06');
    expect(create.headers.authorization).toBe('Bearer rw-test');
    expect(create.body).toEqual({
      model: MODEL,
      promptText: request.prompt,
      ratio: '720:1280',
      duration: 5,
    });
    expect(need(t.requests[4]).headers.authorization).toBeUndefined();
    expect(video.costUsd).toBe(0.6);
    expect(settled(t.events)).toMatchObject({ usd: 0.6 });
  });

  it('a SAFETY failure is a ContentPolicyError and is settled, because Runway bills it', async () => {
    const t = setup(runway, [
      { status: 200, body: { id: 't-2' } },
      {
        status: 200,
        body: task('FAILED', {
          failure: 'The output was flagged by moderation.',
          failureCode: 'SAFETY.OUTPUT.VIDEO',
        }),
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
    const reserve = t.events[0] as Extract<BudgetEvent, { type: 'reserve' }>;
    expect(settled(t.events).usd).toBe(reserve.estimateUsd);
  });

  it('pending → failed (other code) releases', async () => {
    const t = setup(runway, [
      { status: 200, body: { id: 't-3' } },
      { status: 200, body: task('RUNNING') },
      {
        status: 200,
        body: task('FAILED', { failure: 'Unavailable', failureCode: 'INTERNAL.BAD_OUTPUT' }),
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ServerError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('times out: DELETE cancels the task, releases', async () => {
    const t = setup(runway, [
      { status: 200, body: { id: 't-4' } },
      { status: 200, body: task('THROTTLED') },
      { status: 200, body: task('RUNNING') },
      { status: 204, body: null },
    ]);
    const error = await t.model
      .generate({ ...request, deadlineMs: 10_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    expect(need(t.requests.at(-1))).toMatchObject({
      url: 'https://api.dev.runwayml.com/v1/tasks/t-4',
      method: 'DELETE',
    });
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429 on create; a 400 is not retried', async () => {
    const t = setup(runway, [
      { status: 429, body: { error: 'Too many requests' } },
      { status: 200, body: { id: 't-5' } },
      {
        status: 200,
        body: task('SUCCEEDED', { output: ['https://dnznrvs05pmza.cloudfront.net/a.mp4'] }),
      },
      { status: 200, body: fakeBytes(8), headers: { 'content-type': 'video/mp4' } },
    ]);
    await t.model.generate(request);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);

    const bad = setup(runway, [{ status: 400, body: { error: 'promptText is too long' } }]);
    await expect(bad.model.generate(request)).rejects.toBeInstanceOf(InvalidRequestError);
    expect(bad.requests).toHaveLength(1);
    expect(eventTypes(bad.events)).toEqual(['reserve', 'release']);
  });

  it('uses image_to_video with the first reference image as promptImage', async () => {
    const t = setup(runway, [{ status: 200, body: { id: 't-6' } }]);
    await t.model.submit({
      ...request,
      aspectRatio: '1:1',
      referenceImages: [{ mimeType: 'image/png', data: 'AAAA' }],
    });
    expect(need(t.requests[0]).url).toBe('https://api.dev.runwayml.com/v1/image_to_video');
    expect(need(t.requests[0]).body).toMatchObject({
      ratio: '960:960',
      promptImage: 'data:image/png;base64,AAAA',
    });
  });
});
