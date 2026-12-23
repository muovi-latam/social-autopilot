import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineSource, toNewSignal, toRecordCost, type CollectResult } from '../contract.js';
import { SourceConfigError, runSource } from '../runSource.js';
import { fakeTokens, noSleep } from './helpers.js';

const since = new Date('2026-12-14T00:00:00Z');
const until = new Date('2026-12-21T00:00:00Z');

/** A plugin that returns whatever the test hands it, to exercise the wrapper alone. */
function echoPlugin(result: CollectResult, seen: { secrets?: unknown } = {}) {
  return defineSource({
    id: 'echo',
    description: 'test',
    configSchema: z.object({ n: z.number().default(1) }).strict(),
    secrets: [
      { name: 'token', required: false, description: 'optional' },
      { name: 'apiKey', required: false, description: 'optional' },
    ],
    async collect({ secrets }) {
      seen.secrets = secrets;
      return result;
    },
  });
}

const base = {
  source: 'echo',
  kind: 'event' as const,
  observedAt: '2026-12-15T10:00:00Z',
  payload: {},
};

const run = (result: CollectResult, extra: Partial<Parameters<typeof runSource>[1]> = {}) =>
  runSource(echoPlugin(result), { config: {}, since, until, sleep: noSleep, ...extra });

describe('runSource', () => {
  it('rejects an invalid config before the plugin runs', async () => {
    await expect(run({ signals: [], costs: [] }, { config: { n: 'x' } })).rejects.toBeInstanceOf(
      SourceConfigError,
    );
    await expect(run({ signals: [], costs: [] }, { config: { extra: 1 } })).rejects.toThrow(
      /Invalid config for source "echo"/,
    );
  });

  it('rejects since >= until', async () => {
    await expect(run({ signals: [], costs: [] }, { since: until, until: since })).rejects.toThrow(
      RangeError,
    );
  });

  it('passes only declared secrets to the plugin', async () => {
    const seen: { secrets?: unknown } = {};
    await runSource(echoPlugin({ signals: [], costs: [] }, seen), {
      config: {},
      since,
      until,
      secrets: { token: 'abc', other: 'not-for-this-plugin' },
    });
    expect(seen.secrets).toEqual({ token: 'abc', apiKey: undefined });
  });

  it('rejects signals without a valid observedAt', async () => {
    const result = await run({
      signals: [
        { ...base, externalKey: 'a', summary: 'No date', observedAt: undefined as never },
        { ...base, externalKey: 'b', summary: 'Bad date', observedAt: 'yesterday' },
        { ...base, externalKey: 'c', summary: 'Good' },
      ],
      costs: [],
    });
    expect(result.signals.map((s) => s.externalKey)).toEqual(['c']);
    expect(result.warnings.filter((w) => w.code === 'signal_rejected')).toHaveLength(2);
  });

  it('redacts secrets and PII in summaries and nested payload strings', async () => {
    const result = await run({
      signals: [
        {
          ...base,
          externalKey: 'pr:1',
          summary: `Rotate ${fakeTokens.github}; ask ops@example.com`,
          payload: { notes: [{ text: `key ${fakeTokens.stripe} call +1 555 010 0199` }] },
        },
      ],
      costs: [],
    });
    const serialised = JSON.stringify(result.signals);
    expect(serialised).not.toContain(fakeTokens.github);
    expect(serialised).not.toContain(fakeTokens.stripe);
    expect(serialised).not.toContain('ops@example.com');
    expect(serialised).not.toContain('555 010 0199');
    expect(result.signals[0]?.summary).toBe('Rotate [REDACTED:github-token]; ask [REDACTED:email]');
    const warning = result.warnings.find((w) => w.code === 'redacted');
    expect(warning?.externalKey).toBe('pr:1');
    expect(warning?.message).not.toContain(fakeTokens.github);
  });

  it('redacts the plugin’s own secret values if it echoes them', async () => {
    const result = await run(
      {
        signals: [{ ...base, externalKey: 'x', summary: 'debug: used some-long-configured-key' }],
        costs: [],
        warnings: [{ code: 'debug', message: 'header was some-long-configured-key' }],
      },
      { secrets: { apiKey: 'some-long-configured-key' } },
    );
    expect(JSON.stringify(result)).not.toContain('some-long-configured-key');
  });

  it('drops a sourceUrl that carries a secret but keeps the signal', async () => {
    const result = await run({
      signals: [
        {
          ...base,
          externalKey: 'u',
          summary: 'Feed item',
          sourceUrl: `https://example.com/a?api_key=${fakeTokens.generic}`,
        },
      ],
      costs: [],
    });
    expect(result.signals[0]?.sourceUrl).toBeUndefined();
    expect(result.warnings.map((w) => w.code)).toContain('source_url_dropped');
  });

  it('caps the summary and payload strings, and drops an oversized payload', async () => {
    const long = 'word '.repeat(200);
    const result = await run({
      signals: [
        { ...base, externalKey: 'long', summary: long, payload: { body: 'x'.repeat(5000) } },
        {
          ...base,
          externalKey: 'huge',
          summary: 'Huge payload',
          payload: Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => [`k${i}`, 'y'.repeat(1900)]),
          ),
        },
      ],
      costs: [],
    });
    const [first, second] = result.signals;
    expect(first?.summary.length).toBeLessThanOrEqual(280);
    expect(first?.summary.endsWith('…')).toBe(true);
    expect(String(first?.payload.body).length).toBeLessThanOrEqual(2000);
    expect(second?.payload).toEqual({});
    expect(result.warnings.map((w) => w.code)).toContain('payload_dropped');
  });

  it('keeps the first of two signals with the same externalKey', async () => {
    const result = await run({
      signals: [
        { ...base, externalKey: 'same', summary: 'First' },
        { ...base, externalKey: 'same', summary: 'Second' },
      ],
      costs: [],
    });
    expect(result.signals.map((s) => s.summary)).toEqual(['First']);
  });

  it('rejects a signal whose kind is not event, aggregate or content', async () => {
    const result = await run({
      signals: [{ ...base, externalKey: 'k', summary: 'x', kind: 'gossip' as never }],
      costs: [],
    });
    expect(result.signals).toEqual([]);
  });

  it('records costs under the collect step and skips invalid ones', async () => {
    const result = await run({
      signals: [],
      costs: [
        { provider: 'echo', unit: 'requests', units: 3, usd: 0 },
        { provider: '', unit: 'requests', units: -1, usd: 0 },
      ],
    });
    expect(result.costs).toEqual([
      { provider: 'echo', unit: 'requests', units: 3, usd: 0, step: 'collect' },
    ]);
    expect(result.warnings.map((w) => w.code)).toContain('cost_rejected');
  });

  it('stops before collecting when already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(run({ signals: [], costs: [] }, { signal: controller.signal })).rejects.toThrow(
      'stop',
    );
  });

  it('maps to the server inputs, carrying the kind in the payload', async () => {
    const result = await run({
      signals: [{ ...base, externalKey: 'm', summary: 'Hello', payload: { a: 1 } }],
      costs: [],
    });
    const brandId = '00000000-0000-4000-8000-000000000001';
    const signal = result.signals[0];
    expect(signal && toNewSignal(signal, brandId)).toEqual({
      brandId,
      source: 'echo',
      externalKey: 'm',
      summary: 'Hello',
      sourceUrl: null,
      observedAt: '2026-12-15T10:00:00.000Z',
      payload: { a: 1, kind: 'event' },
    });
    expect(toRecordCost({ provider: 'x', unit: 'requests', units: 1, usd: 0 }, brandId)).toEqual({
      brandId,
      step: 'collect',
      provider: 'x',
      unit: 'requests',
      units: 1,
      usd: 0,
    });
  });
});
