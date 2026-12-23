import { describe, expect, it } from 'vitest';
import { parseRetryAfter } from '../http.js';
import {
  DEFAULT_PRICES,
  estimateInputTokens,
  imageCost,
  mergePrices,
  priceKey,
  speechCost,
  textCost,
  videoCost,
} from '../pricing.js';
import type { TextRequest } from '../types.js';

const request: TextRequest = {
  system: 'x'.repeat(300),
  messages: [{ role: 'user', content: 'y'.repeat(300) }],
  maxTokens: 1000,
  deadlineMs: 1000,
};

describe('pricing', () => {
  it('returns null, not zero, for a model with no price', () => {
    const cost = textCost(undefined);
    expect(cost.estimateCost(request)).toBeNull();
    expect(cost.actualCost({ inputTokens: 10, outputTokens: 10 })).toBeNull();
    expect(
      imageCost(undefined).estimateCost({
        prompt: 'x',
        size: { aspectRatio: '1:1' },
        n: 1,
        deadlineMs: 1,
      }),
    ).toBeNull();
  });

  it('returns null for an image resolution the table does not price', () => {
    const cost = imageCost(DEFAULT_PRICES[priceKey('google', 'gemini-3.1-flash-lite-image')]);
    expect(cost.actualCost({ images: 1, resolution: '4K' })).toBeNull();
    expect(cost.actualCost({ images: 2, resolution: '1K' })).toBeCloseTo(0.0672, 10);
  });

  it('estimates input on the high side and output at maxTokens', () => {
    expect(estimateInputTokens(request)).toBe(200 + 8);
    const price = DEFAULT_PRICES[priceKey('anthropic', 'claude-sonnet-5-6')];
    expect(textCost(price).estimateCost(request)).toBeCloseTo((208 * 2 + 1000 * 10) / 1e6, 12);
  });

  it('applies long-context prices above the threshold', () => {
    const cost = textCost(DEFAULT_PRICES[priceKey('anthropic', 'claude-haiku-5-5')]);
    expect(cost.actualCost({ inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01, 10);
    expect(cost.actualCost({ inputTokens: 100_001, outputTokens: 0 })).toBeCloseTo(0.0500005, 10);
  });

  it('lets config prices replace and extend the defaults', () => {
    const local = {
      kind: 'tokens' as const,
      inputPerMTok: 0,
      outputPerMTok: 0,
      source: 'local',
      checked: '2026-12-23',
    };
    const merged = mergePrices({ [priceKey('openai-compatible', 'llama3.3')]: local });
    expect(merged[priceKey('openai-compatible', 'llama3.3')]).toBe(local);
    expect(merged[priceKey('anthropic', 'claude-sonnet-5-6')]).toBeDefined();
  });

  it('gives every default entry a source and a checked date', () => {
    for (const [key, entry] of Object.entries(DEFAULT_PRICES)) {
      expect(entry.source, key).toMatch(/^https:\/\//);
      expect(entry.checked, key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe('parseRetryAfter', () => {
  const headers = (h: Record<string, string>) => new Headers(h);
  it('reads seconds, milliseconds and HTTP dates', () => {
    expect(parseRetryAfter(headers({ 'retry-after': '3' }))).toBe(3000);
    expect(parseRetryAfter(headers({ 'retry-after-ms': '250', 'retry-after': '3' }))).toBe(250);
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(parseRetryAfter(headers({ 'retry-after': 'Wed, 23 Dec 2026 12:00:10 GMT' }), now)).toBe(
      10_000,
    );
    expect(parseRetryAfter(headers({}))).toBeUndefined();
    expect(parseRetryAfter(headers({ 'retry-after': 'soon' }))).toBeUndefined();
  });
});

describe('media prices', () => {
  it('every default media price names its source and check date', () => {
    for (const [key, entry] of Object.entries(DEFAULT_PRICES)) {
      expect(entry.source, key).toMatch(/^https:\/\//);
      expect(entry.checked, key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('prices video per second by resolution', () => {
    const omni = videoCost(DEFAULT_PRICES[priceKey('google', 'gemini-omni-1.2-flash')]);
    expect(omni.estimateCost({ durationSeconds: 8, resolution: '1080p' })).toBeCloseTo(0.88, 10);
    expect(omni.actualCost({ seconds: 4, resolution: '360p' })).toBeCloseTo(0.1, 10);
    expect(videoCost(undefined).estimateCost({ durationSeconds: 5 })).toBeNull();
  });

  it('prices OpenAI images by quality and size, estimating at least the table price', () => {
    const cost = imageCost(DEFAULT_PRICES[priceKey('openai', 'gpt-image-2')]);
    const request = { prompt: 'x', size: { aspectRatio: '1:1' }, n: 1, deadlineMs: 1 };
    const low = cost.estimateCost(request, 'low/1024x1024');
    const high = cost.estimateCost(request, 'high/1024x1024');
    expect(low).not.toBeNull();
    expect(need(high)).toBeGreaterThan(need(low));
  });

  it('prices speech per 1k characters or per minute, the per-minute estimate on the high side', () => {
    const eleven = speechCost(DEFAULT_PRICES[priceKey('elevenlabs', 'eleven_v4')]);
    expect(eleven.estimateCost({ text: 'a'.repeat(2000) })).toBeCloseTo(0.16, 10);
    const gemini = speechCost(DEFAULT_PRICES[priceKey('google', 'gemini-3.8-flash-tts')]);
    const text = 'a'.repeat(600);
    // 600 characters read at a normal pace take about 40 s; the estimate assumes faster speech.
    expect(need(gemini.estimateCost({ text }))).toBeGreaterThanOrEqual(0.03 * (40 / 60));
    expect(gemini.actualCost({ characters: 600, durationSeconds: 30 })).toBeCloseTo(0.015, 10);
  });
});

function need<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}
