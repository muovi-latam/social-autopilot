import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseSourcesFile } from '../config.js';

const exampleFile = resolve(import.meta.dirname, '../../../../../sources.example.yaml');

describe('sources config', () => {
  it('reads the committed example, every entry valid once enabled', () => {
    const raw = parseYaml(readFileSync(exampleFile, 'utf8')) as {
      brands: Record<string, { enabled?: boolean }[]>;
    };
    for (const entries of Object.values(raw.brands)) for (const e of entries) e.enabled = true;
    const setup = parseSourcesFile(raw);
    expect(setup.problems).toEqual([]);
    expect(setup.cron).toBe('0 6 * * *');
    expect(setup.brands.example?.map((s) => [s.id, s.pluginId, s.problem])).toEqual([
      ['company-blog', 'rss', undefined],
      ['booking-app', 'github', undefined],
    ]);
    expect(setup.brands.example?.[1]?.secretsEnv).toEqual({ token: 'GITHUB_TOKEN' });
  });

  it('defaults to a daily 06:00 run and skips disabled sources', () => {
    const setup = parseSourcesFile({
      brands: { example: [{ plugin: 'rss', enabled: false, config: {} }] },
    });
    expect(setup).toMatchObject({ cron: '0 6 * * *', lookbackDays: 8, problems: [] });
    expect(setup.brands.example).toEqual([]);
  });

  it('fails only the bad entries, saying why', () => {
    const setup = parseSourcesFile({
      brands: {
        example: [
          { plugin: 'carrier-pigeon' },
          { plugin: 'manual' },
          { id: 'leaky', plugin: 'rss', config: { url: 'https://feed.example/rss', token: 'abc' } },
          { id: 'bad-url', plugin: 'rss', config: { url: 'not a url' } },
          { id: 'feed', plugin: 'rss', config: { url: 'https://feed.example/rss' } },
          { id: 'feed', plugin: 'rss', config: { url: 'https://feed.example/other' } },
        ],
      },
    });
    expect(setup.brands.example?.map((s) => s.problem)).toEqual([
      expect.stringMatching(/unknown plugin "carrier-pigeon"/),
      expect.stringMatching(/team notes are collected automatically/),
      expect.stringMatching(/secrets do not belong in the file \(found token\)/),
      expect.stringMatching(/invalid config: url/),
      undefined,
      expect.stringMatching(/duplicate source id "feed"/),
    ]);
  });

  it('refuses a secret value where an environment variable name belongs', () => {
    const setup = parseSourcesFile({
      brands: { example: [{ plugin: 'github', secretsEnv: { token: 'ghp_not_a_name' } }] },
    });
    expect(setup.problems[0]).toMatch(/secretsEnv\.token: must be an environment variable name/);
  });
});
