import { describe, expect, it } from 'vitest';
import { createModels, createStepModels, parseModelsConfig } from '../config.js';
import {
  ContentPolicyError,
  DeadlineError,
  MediaDownloadError,
  ModelConfigError,
  ServerError,
} from '../errors.js';
import { isNoGeneration } from '../types.js';
import {
  eventTypes,
  fakeBytes,
  instantClock,
  need,
  recordingBudget,
  scriptedFetch,
} from './helpers.js';

// A fictional rendering service, configured only in YAML (here as the parsed object).
const text = {
  plan: { provider: 'anthropic', model: 'claude-sonnet-5-6', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  draft: { provider: 'anthropic', model: 'claude-haiku-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  check: { provider: 'anthropic', model: 'claude-haiku-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY' },
};
const price = {
  kind: 'image',
  perImage: { '*': 0.02 },
  source: 'https://render.example.test/pricing',
  checked: '2026-12-23',
};
const asyncImage = {
  provider: 'http',
  model: 'example-render-v2',
  request: {
    method: 'POST',
    url: 'https://api.render.example.test/v2/jobs',
    headers: {
      authorization: { env: 'EXAMPLE_RENDER_KEY', prefix: 'Bearer ' },
      'x-client': 'social-autopilot',
    },
    body: { input: { prompt: '{{prompt}}', ratio: '{{aspectRatio}}' }, format: 'png' },
  },
  result: { path: 'result.files[0].url', as: 'url' },
  poll: {
    url: 'https://api.render.example.test/v2/jobs/{{jobId}}',
    jobIdPath: 'job.id',
    statusPath: 'job.state',
    doneValues: ['done'],
    failedValues: ['error'],
    refusedValues: ['rejected'],
    errorPath: 'job.reason',
    intervalMs: 1000,
    cancel: { method: 'DELETE', url: 'https://api.render.example.test/v2/jobs/{{jobId}}' },
  },
  downloadHosts: ['cdn.render.example.test'],
  price,
};
const env = { ANTHROPIC_API_KEY: 'a', EXAMPLE_RENDER_KEY: 'render-secret' };
const imageRequest = {
  prompt: 'A tiled bathroom',
  size: { aspectRatio: '4:5' },
  n: 1,
  deadlineMs: 60_000,
};

function build(image: unknown, script: Parameters<typeof scriptedFetch>, envVars = env) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget();
  const { clock } = instantClock();
  const config = parseModelsConfig({ steps: { ...text, image } });
  const models = createModels(config, { budget, env: envVars, fetch, clock });
  return { image: need(models.image), requests, events };
}

describe('generic HTTP adapter', () => {
  it('renders the body template, sends env-only headers, polls the job, extracts the result path', async () => {
    const t = build(asyncImage, [
      { status: 202, body: { job: { id: 'j-9', state: 'queued' } } },
      { status: 200, body: { job: { id: 'j-9', state: 'running' } } },
      {
        status: 200,
        body: {
          job: { id: 'j-9', state: 'done' },
          result: { files: [{ url: 'https://cdn.render.example.test/j-9.png' }] },
        },
      },
      { status: 200, body: fakeBytes(16), headers: { 'content-type': 'image/png' } },
    ]);
    const result = await t.image.generate(imageRequest);
    const submit = need(t.requests[0]);
    expect(submit).toMatchObject({
      url: 'https://api.render.example.test/v2/jobs',
      method: 'POST',
    });
    expect(submit.headers.authorization).toBe('Bearer render-secret');
    expect(submit.headers['x-client']).toBe('social-autopilot');
    expect(submit.body).toEqual({
      input: { prompt: 'A tiled bathroom', ratio: '4:5' },
      format: 'png',
    });
    expect(need(t.requests[1])).toMatchObject({
      url: 'https://api.render.example.test/v2/jobs/j-9',
      method: 'GET',
    });
    expect(isNoGeneration(result)).toBe(false);
    if (isNoGeneration(result)) return;
    expect(result.images[0]).toMatchObject({ mimeType: 'image/png' });
    expect(result.label).toEqual({
      aiGenerated: true,
      provider: 'http',
      model: 'example-render-v2',
    });
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
    expect((t.events[1] as { cost: { usd: number } }).cost.usd).toBe(0.02);
  });

  it('a refused status is a ContentPolicyError, released', async () => {
    const t = build(asyncImage, [
      { status: 202, body: { job: { id: 'j-1', state: 'queued' } } },
      { status: 200, body: { job: { id: 'j-1', state: 'rejected', reason: 'unsafe prompt' } } },
    ]);
    await expect(t.image.generate(imageRequest)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('a failed status is a ServerError, released', async () => {
    const t = build(asyncImage, [
      { status: 202, body: { job: { id: 'j-2', state: 'queued' } } },
      { status: 200, body: { job: { id: 'j-2', state: 'error', reason: 'worker crashed' } } },
    ]);
    const error = await t.image.generate(imageRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect((error as Error).message).toMatch(/worker crashed/);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('times out: calls the configured cancel and releases', async () => {
    const pending = Array.from({ length: 5 }, () => ({
      status: 200,
      body: { job: { id: 'j-3', state: 'running' } },
    }));
    const t = build(asyncImage, [
      { status: 202, body: { job: { id: 'j-3', state: 'queued' } } },
      ...pending,
      { status: 204, body: null },
    ]);
    const error = await t.image
      .generate({ ...imageRequest, deadlineMs: 5000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineError);
    expect(need(t.requests.at(-1))).toMatchObject({
      url: 'https://api.render.example.test/v2/jobs/j-3',
      method: 'DELETE',
    });
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('downloads only from the configured hosts', async () => {
    const t = build(asyncImage, [
      { status: 202, body: { job: { id: 'j-4', state: 'queued' } } },
      {
        status: 200,
        body: {
          job: { state: 'done' },
          result: { files: [{ url: 'https://other.example.test/x.png' }] },
        },
      },
    ]);
    await expect(t.image.generate(imageRequest)).rejects.toBeInstanceOf(MediaDownloadError);
  });

  it('a synchronous base64 API needs no poll', async () => {
    const sync = {
      provider: 'http',
      model: 'example-sync',
      request: {
        method: 'POST',
        url: 'https://sync.example.test/generate',
        headers: { 'x-api-key': { env: 'EXAMPLE_RENDER_KEY' } },
        body: { prompt: '{{prompt}}' },
      },
      result: { path: "data['image-b64']", as: 'base64', mimeType: 'image/jpeg' },
      price,
    };
    const b64 = Buffer.from(fakeBytes(20)).toString('base64');
    const t = build(sync, [{ status: 200, body: { data: { 'image-b64': b64 } } }]);
    const result = await t.image.generate(imageRequest);
    if (isNoGeneration(result)) throw new Error('expected an image');
    expect(need(t.requests[0]).headers['x-api-key']).toBe('render-secret');
    expect(result.images[0]).toMatchObject({ mimeType: 'image/jpeg', data: b64 });
  });

  it('maps configured content-policy codes on an error answer', async () => {
    const t = build({ ...asyncImage, contentPolicyCodes: ['prompt_blocked'] }, [
      { status: 400, body: { error: { code: 'prompt_blocked', message: 'Not allowed' } } },
    ]);
    await expect(t.image.generate(imageRequest)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });
});

describe('generic HTTP config checks', () => {
  const parse = (image: unknown) => () => parseModelsConfig({ steps: { ...text, image } });
  const withHeaders = (headers: Record<string, unknown>) => ({
    ...asyncImage,
    request: { ...asyncImage.request, headers },
  });

  it('refuses a literal secret in a header', () => {
    expect(parse(withHeaders({ authorization: 'Bearer sk-live-123' }))).toThrow(ModelConfigError);
    expect(parse(withHeaders({ 'x-api-key': 'abc123' }))).toThrow(/must be \{ env: NAME \}/);
    expect(parse(withHeaders({ 'x-custom': 'Token abc' }))).toThrow(/must be \{ env: NAME \}/);
  });

  it('refuses secret-named keys with a literal value anywhere, but allows { env } values', () => {
    expect(
      parse({ ...asyncImage, request: { ...asyncImage.request, body: { api_key: 'x' } } }),
    ).toThrow(/API keys do not belong/);
    expect(
      parse(
        withHeaders({ authorization: { env: 'EXAMPLE_RENDER_KEY' }, key: { env: 'OTHER_KEY' } }),
      ),
    ).not.toThrow();
  });

  it('refuses a secret in the URL query', () => {
    expect(
      parse({
        ...asyncImage,
        request: { ...asyncImage.request, url: 'https://x.example.test/a?api_key=1' },
      }),
    ).toThrow(/secrets do not go in URLs/);
  });

  it('refuses unknown template fields and unsafe result paths', () => {
    expect(
      parse({
        ...asyncImage,
        request: { ...asyncImage.request, body: { p: '{{process.env.X}}' } },
      }),
    ).toThrow(/is not a template field/);
    expect(
      parse({ ...asyncImage, request: { ...asyncImage.request, body: { p: '{{seed}}' } } }),
    ).toThrow(/unknown template field \{\{seed\}\}/);
    expect(parse({ ...asyncImage, result: { as: 'url', path: 'a.__proto__.b' } })).toThrow(
      /dot\/bracket/,
    );
  });

  it('reports an unset env variable and a missing price as step problems', () => {
    const { budget } = recordingBudget();
    const config = parseModelsConfig({
      steps: { ...text, image: { ...asyncImage, price: undefined } },
    });
    const { models, problems } = createStepModels(config, {
      budget,
      env: { ANTHROPIC_API_KEY: 'a' },
    });
    expect(models.image).toBeUndefined();
    expect(problems.image).toEqual([
      'environment variable EXAMPLE_RENDER_KEY is not set',
      'http/example-render-v2 has no image price, so its cost would be unknown; add it under prices (0 for a local model)',
    ]);
  });

  it('refuses a price of the wrong kind for the step', () => {
    const { budget } = recordingBudget();
    const config = parseModelsConfig({
      steps: {
        ...text,
        video: { ...asyncImage, price: { ...price } },
      },
    });
    const { problems } = createStepModels(config, { budget, env });
    expect(problems.video?.[0]).toMatch(/has no video price/);
  });
});

describe('provider none', () => {
  it('returns NoGenerationConfigured for each media step, with no spend', async () => {
    const { budget, events } = recordingBudget();
    const config = parseModelsConfig({
      steps: {
        ...text,
        image: { provider: 'none', reason: 'use the media library' },
        video: { provider: 'none' },
        voice: { provider: 'none' },
      },
    });
    const models = createModels(config, { budget, env });
    const image = await need(models.image).generate(imageRequest);
    expect(image).toEqual({
      kind: 'no-generation',
      step: 'image',
      reason: 'use the media library',
    });
    expect(
      isNoGeneration(
        await need(models.video).submit({
          prompt: 'x',
          durationSeconds: 5,
          aspectRatio: '9:16',
          deadlineMs: 1,
        }),
      ),
    ).toBe(true);
    expect(
      isNoGeneration(await need(models.voice).generate({ text: 'x', voice: 'v', deadlineMs: 1 })),
    ).toBe(true);
    expect(events).toEqual([]);
  });
});
