import { describe, expect, it } from 'vitest';
import { fakeTokens, fixture, json, noSleep, stubFetch } from '../../__tests__/helpers.js';
import { runSource } from '../../runSource.js';
import { githubSource, parseChangelog } from '../github.js';
import { GitHubRateLimitError } from '../githubClient.js';

const since = new Date('2026-12-14T00:00:00Z');
const until = new Date('2026-12-21T00:00:00Z');
const API = 'https://api.github.com';
const REPO = '/repos/example-org/acme-shop';

type Json = Record<string, unknown>;
const pullsPage1 = () => JSON.parse(fixture('github-pulls-page1.json')) as Json[];
const pullsPage2 = () => JSON.parse(fixture('github-pulls-page2.json')) as Json[];
const releases = () => JSON.parse(fixture('github-releases.json')) as Json[];

const link = (page: number) =>
  `<${API}${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}>; rel="next", <${API}${REPO}/pulls?page=9>; rel="last"`;

/** A fake GitHub: two pages of pull requests (and a third that must never be requested). */
function fakeGitHub(
  overrides: { page1?: Json[]; changelog?: string; releases?: Json[] } = {},
): ReturnType<typeof stubFetch> {
  return stubFetch([
    (url) =>
      url.pathname === `${REPO}/pulls` && !url.searchParams.has('page')
        ? json(overrides.page1 ?? pullsPage1(), { link: link(2) })
        : undefined,
    (url) =>
      url.pathname === `${REPO}/pulls` && url.searchParams.get('page') === '2'
        ? json(pullsPage2(), { link: link(3) })
        : undefined,
    (url) =>
      url.pathname === `${REPO}/pulls` && url.searchParams.get('page') === '3'
        ? json([{ number: 1, title: 'Should never be fetched', merged_at: null }])
        : undefined,
    (url) =>
      url.pathname === `${REPO}/releases` ? json(overrides.releases ?? releases()) : undefined,
    (url) =>
      url.pathname === `${REPO}/contents/CHANGELOG.md`
        ? new Response(overrides.changelog ?? fixture('CHANGELOG.md'))
        : undefined,
  ]);
}

const config = (extra: Record<string, unknown> = {}) => ({
  owner: 'example-org',
  repo: 'acme-shop',
  ...extra,
});

describe('github source', () => {
  it('collects merged pull requests in the window across pages, then stops', async () => {
    const { fetch, requests } = fakeGitHub();
    const result = await runSource(githubSource, {
      config: config({ include: ['prs'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });

    expect(result.signals.map((s) => s.externalKey)).toEqual([
      'github:example-org/acme-shop:pr:58',
      'github:example-org/acme-shop:pr:56',
      'github:example-org/acme-shop:pr:55',
      'github:example-org/acme-shop:pr:54',
    ]);
    expect(result.signals[0]).toEqual({
      source: 'github',
      externalKey: 'github:example-org/acme-shop:pr:58',
      kind: 'event',
      summary: 'Merged pull request #58: Recurring orders for team accounts',
      sourceUrl: 'https://github.com/example-org/acme-shop/pull/58',
      observedAt: '2026-12-19T15:20:00.000Z',
      payload: {
        type: 'pull_request',
        repository: 'example-org/acme-shop',
        number: 58,
        title: 'Recurring orders for team accounts',
        labels: ['feature'],
        mergedAt: '2026-12-19T15:20:00Z',
        baseBranch: 'main',
      },
    });
    // Page 3 is listed in the Link header but page 2 already reached the window's start.
    expect(requests.map((r) => new URL(r.url).searchParams.get('page'))).toEqual([null, '2']);
    expect(result.costs).toEqual([
      { provider: 'github', unit: 'requests', units: 2, usd: 0, step: 'collect' },
    ]);
  });

  it('never reads PR bodies or author logins by default', async () => {
    const page1 = pullsPage1();
    const pr58 = page1[1];
    if (pr58) pr58.body = `deploy key ${fakeTokens.github} and ping ana@example.com`;
    const { fetch } = fakeGitHub({ page1 });
    const result = await runSource(githubSource, {
      config: config({ include: ['prs'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('deploy key');
    expect(serialised).not.toContain('fictional-dev');
  });

  it('passes an opted-in PR body through the secret scanner', async () => {
    const page1 = pullsPage1();
    const pr58 = page1[1];
    if (pr58) pr58.body = `<!-- template -->Uses ${fakeTokens.githubPat} for the sync job.`;
    const { fetch } = fakeGitHub({ page1 });
    const result = await runSource(githubSource, {
      config: config({ include: ['prs'], includePrBody: true }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    const body = result.signals.find((s) => s.externalKey.endsWith(':pr:58'))?.payload.body;
    expect(body).toBe('Uses [REDACTED:github-token] for the sync job.');
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'redacted',
        externalKey: 'github:example-org/acme-shop:pr:58',
      }),
    );
  });

  it('redacts a secret pasted into a PR title', async () => {
    const page1 = pullsPage1();
    const pr55 = page1[4];
    if (pr55) pr55.title = `Fix timezone (temp key ${fakeTokens.awsKeyId})`;
    const { fetch } = fakeGitHub({ page1 });
    const result = await runSource(githubSource, {
      config: config({ include: ['prs'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    const signal = result.signals.find((s) => s.externalKey.endsWith(':pr:55'));
    expect(signal?.summary).toBe(
      'Merged pull request #55: Fix timezone (temp key [REDACTED:aws-access-key-id])',
    );
    expect(JSON.stringify(result)).not.toContain(fakeTokens.awsKeyId);
  });

  it('filters by labels, case-insensitively', async () => {
    const { fetch } = fakeGitHub();
    const result = await runSource(githubSource, {
      config: config({
        include: ['prs'],
        labels: { include: ['feature', 'fix'], exclude: ['DOCS'] },
      }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    // 56 has neither feature nor fix; 54 has docs, which is excluded.
    expect(result.signals.map((s) => s.payload.number)).toEqual([58, 55]);
  });

  it('gives the same externalKeys on a second run', async () => {
    const keys = async () => {
      const { fetch } = fakeGitHub();
      const result = await runSource(githubSource, {
        config: config({ include: ['releases', 'prs', 'changelog'] }),
        since,
        until,
        fetch,
        sleep: noSleep,
      });
      return result.signals.map((s) => s.externalKey);
    };
    const first = await keys();
    expect(first.length).toBeGreaterThan(0);
    expect(await keys()).toEqual(first);
  });

  it('collects published releases only, without notes unless asked', async () => {
    const { fetch } = fakeGitHub();
    const result = await runSource(githubSource, {
      config: config({ include: ['releases'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toMatchObject({
      externalKey: 'github:example-org/acme-shop:release:9002',
      summary: 'Released v2.3.0: Recurring orders',
      observedAt: '2026-12-18T12:30:00.000Z',
    });
    expect(result.signals[0]?.payload.notes).toBeUndefined();

    const withPre = await runSource(githubSource, {
      config: config({
        include: ['releases'],
        includePrereleases: true,
        includeReleaseNotes: true,
      }),
      since,
      until,
      fetch: fakeGitHub().fetch,
      sleep: noSleep,
    });
    expect(withPre.signals.map((s) => s.payload.tag)).toEqual(['v2.3.0', 'v2.3.0-rc.1']);
    expect(withPre.signals[0]?.payload.notes).toContain('Recurring orders');
  });

  it('reads only the allowlisted changelog path and keeps sections in the window', async () => {
    const { fetch, requests } = fakeGitHub();
    const result = await runSource(githubSource, {
      config: config({ include: ['changelog'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([`${REPO}/contents/CHANGELOG.md`]);
    expect(requests[0]?.headers.accept).toBe('application/vnd.github.raw+json');
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]).toMatchObject({
      externalKey: 'github:example-org/acme-shop:changelog:CHANGELOG.md:2.3.0',
      summary: 'Changelog 2.3.0: Recurring orders for team accounts',
      observedAt: '2026-12-18T00:00:00.000Z',
      payload: {
        entries: [
          'Recurring orders for team accounts',
          'Export orders to CSV',
          'Timezone in the weekly report',
        ],
      },
    });
  });

  it('redacts a secret in a changelog section', async () => {
    const changelog = fixture('CHANGELOG.md').replace(
      '- Export orders to CSV',
      `- Export orders to CSV (set EXPORT_TOKEN=${fakeTokens.generic})`,
    );
    const { fetch } = fakeGitHub({ changelog });
    const result = await runSource(githubSource, {
      config: config({ include: ['changelog'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    expect(JSON.stringify(result)).not.toContain(fakeTokens.generic);
    expect(result.signals[0]?.payload.entries).toContain(
      'Export orders to CSV (set EXPORT_TOKEN=[REDACTED:generic-secret])',
    );
  });

  it('refuses changelog paths outside the repository or that are not text changelogs', async () => {
    for (const path of ['../secrets.md', '/etc/passwd', 'src/.env', 'docs//CHANGELOG.md']) {
      await expect(
        runSource(githubSource, {
          config: config({ include: ['changelog'], changelogPaths: [path] }),
          since,
          until,
          fetch: fakeGitHub().fetch,
          sleep: noSleep,
        }),
      ).rejects.toThrow(/Invalid config/);
    }
  });

  it('warns when the changelog is missing', async () => {
    const { fetch } = stubFetch([]);
    const result = await runSource(githubSource, {
      config: config({ include: ['changelog'] }),
      since,
      until,
      fetch,
      sleep: noSleep,
    });
    expect(result.signals).toEqual([]);
    expect(result.warnings.map((w) => w.code)).toEqual(['changelog_missing']);
  });

  it('sends the token only when one is configured', async () => {
    const anonymous = fakeGitHub();
    await runSource(githubSource, {
      config: config({ include: ['releases'] }),
      since,
      until,
      fetch: anonymous.fetch,
      sleep: noSleep,
    });
    expect(anonymous.requests[0]?.headers.authorization).toBeUndefined();
    expect(anonymous.requests[0]?.headers['x-github-api-version']).toBe('2026-03-10');

    const authed = fakeGitHub();
    await runSource(githubSource, {
      config: config({ include: ['releases'] }),
      since,
      until,
      secrets: { token: 'test-token-not-real' },
      fetch: authed.fetch,
      sleep: noSleep,
    });
    expect(authed.requests[0]?.headers.authorization).toBe('Bearer test-token-not-real');
  });

  describe('rate limits', () => {
    const releasesRoute = (responses: Response[]) => {
      let call = 0;
      return stubFetch([
        (url) =>
          url.pathname === `${REPO}/releases` ? (responses[call++] ?? json(releases())) : undefined,
      ]);
    };

    it('waits until x-ratelimit-reset on a primary limit, then retries', async () => {
      const resetAt = Math.floor(Date.now() / 1000) + 30;
      const { fetch, requests } = releasesRoute([
        json(
          { message: 'API rate limit exceeded' },
          {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetAt),
          },
          403,
        ),
      ]);
      const waits: number[] = [];
      const result = await runSource(githubSource, {
        config: config({ include: ['releases'] }),
        since,
        until,
        fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(requests).toHaveLength(2);
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThan(25_000);
      expect(waits[0]).toBeLessThanOrEqual(31_000);
      expect(result.signals).toHaveLength(1);
      expect(result.costs[0]?.units).toBe(2);
    });

    it('honours retry-after on a 429', async () => {
      const { fetch } = releasesRoute([
        json({ message: 'secondary rate limit' }, { 'retry-after': '7' }, 429),
      ]);
      const waits: number[] = [];
      await runSource(githubSource, {
        config: config({ include: ['releases'] }),
        since,
        until,
        fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(waits).toEqual([7000]);
    });

    it('backs off at least a minute on a secondary limit without headers', async () => {
      const { fetch } = releasesRoute([
        json({ message: 'secondary rate limit' }, { 'x-ratelimit-remaining': '12' }, 403),
      ]);
      const waits: number[] = [];
      await runSource(githubSource, {
        config: config({ include: ['releases'] }),
        since,
        until,
        fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(waits).toEqual([60_000]);
    });

    it('gives up with GitHubRateLimitError when the reset is too far away', async () => {
      const { fetch } = releasesRoute([
        json(
          {},
          {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
          },
          403,
        ),
      ]);
      await expect(
        runSource(githubSource, {
          config: config({ include: ['releases'] }),
          since,
          until,
          fetch,
          sleep: noSleep,
        }),
      ).rejects.toBeInstanceOf(GitHubRateLimitError);
    });

    it('treats a 403 without rate-limit headers as a permission error', async () => {
      const { fetch, requests } = releasesRoute([json({ message: 'Forbidden' }, {}, 403)]);
      await expect(
        runSource(githubSource, {
          config: config({ include: ['releases'] }),
          since,
          until,
          fetch,
          sleep: noSleep,
        }),
      ).rejects.toThrow(/GitHub API 403/);
      expect(requests).toHaveLength(1);
    });
  });

  it('refuses to follow a pagination link to another host', async () => {
    const { fetch, requests } = stubFetch([
      (url) =>
        url.hostname === 'api.github.com'
          ? json(pullsPage1(), { link: '<https://evil.example.net/steal>; rel="next"' })
          : undefined,
    ]);
    await expect(
      runSource(githubSource, {
        config: config({ include: ['prs'] }),
        since,
        until,
        secrets: { token: 'test-token-not-real' },
        fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/outside the configured API base URL/);
    expect(requests.every((r) => r.url.startsWith(API))).toBe(true);
  });
});

describe('parseChangelog', () => {
  it('reads dated sections and skips undated ones', () => {
    const sections = parseChangelog(
      [
        '# Changelog',
        '## Unreleased',
        '- not yet',
        '## 1.4.0 (2026-12-10)',
        '* one',
        '## v1.3.2 — 2026-11-02',
        '1. two',
      ].join('\n'),
    );
    expect(sections).toEqual([
      {
        heading: '1.4.0 (2026-12-10)',
        version: '1.4.0',
        date: '2026-12-10T00:00:00.000Z',
        lines: ['one'],
      },
      {
        heading: 'v1.3.2 — 2026-11-02',
        version: '1.3.2',
        date: '2026-11-02T00:00:00.000Z',
        lines: ['two'],
      },
    ]);
  });
});
