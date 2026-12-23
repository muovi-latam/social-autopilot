import { describe, expect, it } from 'vitest';
import { ContentPolicyError, QuotaError } from '../errors.js';
import { DEFAULT_PRICES, priceKey } from '../pricing.js';
import { createElevenLabsSpeechModel } from '../providers/elevenlabs.js';
import { createGoogleSpeechModel } from '../providers/googleMedia.js';
import type { SpeechRequest } from '../types.js';
import {
  eventTypes,
  fakeBytes,
  instantClock,
  need,
  recordingBudget,
  scriptedFetch,
  wavBase64,
} from './helpers.js';

const request: SpeechRequest = {
  text: 'Encontrá un plomero de confianza en tu barrio.',
  voice: 'Kore',
  deadlineMs: 60_000,
};

function common(script: Parameters<typeof scriptedFetch>) {
  const { fetch, requests } = scriptedFetch(...script);
  const { budget, events } = recordingBudget();
  const { clock, sleeps } = instantClock();
  return { fetch, requests, budget, events, clock, sleeps };
}

describe('ElevenLabs text to speech', () => {
  const MODEL = 'eleven_v4';
  const setup = (script: Parameters<typeof scriptedFetch>) => {
    const t = common(script);
    const model = createElevenLabsSpeechModel({
      model: MODEL,
      apiKey: 'xi-test',
      step: 'voice',
      budget: t.budget,
      price: need(DEFAULT_PRICES[priceKey('elevenlabs', MODEL)]),
      fetch: t.fetch,
      clock: t.clock,
    });
    return { ...t, model };
  };

  it('posts text and model_id, returns the audio, settles per character', async () => {
    const t = setup([
      { status: 200, body: fakeBytes(200), headers: { 'content-type': 'audio/mpeg' } },
    ]);
    const result = await t.model.generate({ ...request, voice: 'JBFqnCBsd6RMkjVDRZzb' });
    const sent = need(t.requests[0]);
    expect(sent.url).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128',
    );
    expect(sent.headers['xi-api-key']).toBe('xi-test');
    expect(sent.body).toEqual({ text: request.text, model_id: MODEL });
    expect(result.audio.mimeType).toBe('audio/mpeg');
    expect(result.label).toEqual({ aiGenerated: true, provider: 'elevenlabs', model: MODEL });
    const settle = t.events[1] as { cost: { units: number; unit: string; usd: number } };
    expect(settle.cost).toMatchObject({ units: request.text.length, unit: 'characters' });
    expect(settle.cost.usd).toBeCloseTo((request.text.length / 1000) * 0.08, 10);
  });

  it('retries a 429 rate_limit_error, then settles', async () => {
    const t = setup([
      {
        status: 429,
        body: {
          detail: {
            type: 'rate_limit_error',
            code: 'concurrent_limit_exceeded',
            message: 'Too many concurrent requests',
            request_id: 'req_1',
          },
        },
      },
      { status: 200, body: fakeBytes(50), headers: { 'content-type': 'audio/mpeg' } },
    ]);
    await t.model.generate(request);
    expect(t.requests).toHaveLength(2);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });

  it('a quota error is not retried and releases', async () => {
    const t = setup([
      {
        status: 429,
        body: {
          detail: { type: 'rate_limit_error', code: 'quota_exceeded', message: 'Quota exceeded' },
        },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(QuotaError);
    expect(t.requests).toHaveLength(1);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('refuses a non-audio answer and releases', async () => {
    const t = setup([
      { status: 200, body: fakeBytes(10), headers: { 'content-type': 'text/html' } },
    ]);
    await expect(t.model.generate(request)).rejects.toThrow(/expected audio/);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });
});

describe('Gemini speech (Interactions API)', () => {
  const MODEL = 'gemini-3.8-flash-tts';
  const setup = (script: Parameters<typeof scriptedFetch>) => {
    const t = common(script);
    const model = createGoogleSpeechModel({
      model: MODEL,
      apiKey: 'g-test',
      step: 'voice',
      budget: t.budget,
      price: need(DEFAULT_PRICES[priceKey('google', MODEL)]),
      fetch: t.fetch,
      clock: t.clock,
    });
    return { ...t, model };
  };
  // Shape from https://aistudio.google.com/docs/speech-generation
  const ok = (data: string) => ({
    id: 'i-1',
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data }] }],
  });

  it('sends the documented body, reads the WAV duration, settles per minute', async () => {
    const t = setup([{ status: 200, body: ok(wavBase64(3)) }]);
    const result = await t.model.generate(request);
    const sent = need(t.requests[0]);
    expect(sent.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(sent.body).toEqual({
      model: MODEL,
      input: [{ type: 'user_input', content: [{ type: 'text', text: request.text }] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: 'Kore' }] },
    });
    expect(result.audio).toMatchObject({ mimeType: 'audio/wav', durationSeconds: 3 });
    const settle = t.events[1] as { cost: { usd: number } };
    expect(settle.cost.usd).toBeCloseTo(0.03 * (3 / 60), 10);
    const reserve = t.events[0] as { estimateUsd: number };
    expect(reserve.estimateUsd).toBeGreaterThanOrEqual(settle.cost.usd);
  });

  it('maps a blocked interaction to ContentPolicyError, released', async () => {
    const t = setup([
      {
        status: 200,
        body: {
          id: 'i-2',
          status: 'failed',
          errors: [{ code: 'prohibited_content', message: 'no' }],
        },
      },
    ]);
    await expect(t.model.generate(request)).rejects.toBeInstanceOf(ContentPolicyError);
    expect(eventTypes(t.events)).toEqual(['reserve', 'release']);
  });

  it('retries a 429', async () => {
    const t = setup([
      {
        status: 429,
        body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'slow down' } },
      },
      { status: 200, body: ok(wavBase64(1)) },
    ]);
    await t.model.generate(request);
    expect(eventTypes(t.events)).toEqual(['reserve', 'settle']);
  });
});
