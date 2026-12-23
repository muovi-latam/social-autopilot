import { z } from 'zod';
import { defineSource, type SignalInput, type SourceWarning } from '../contract.js';
import { collapseWhitespace } from '../text.js';
import { GitHubClient, type GitHubResponse } from './githubClient.js';

/**
 * Repository source: releases, merged pull requests and the changelog of one
 * GitHub repository (docs/design.md §2, "Repository").
 *
 * Endpoints (REST, GET only):
 * - List releases, GET /repos/{owner}/{repo}/releases
 *   https://docs.github.com/en/rest/releases/releases#list-releases
 * - List pull requests, GET /repos/{owner}/{repo}/pulls?state=closed&sort=updated&direction=desc
 *   https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
 * - Get repository content, GET /repos/{owner}/{repo}/contents/{path} with
 *   Accept: application/vnd.github.raw+json (raw bytes; files up to 100 MB)
 *   https://docs.github.com/en/rest/repos/contents#get-repository-content
 *
 * What it never reads: author logins, reviewers, comments, commits, diffs, and any
 * file other than the configured changelog paths. PR bodies only with `includePrBody`
 * (they hold internal notes and, now and then, a pasted credential); release notes
 * only with `includeReleaseNotes` (they often credit contributors by handle).
 */

const changelogPath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.\-/]+$/, 'letters, digits, "_", ".", "-" and "/" only')
  .refine((p) => !p.startsWith('/') && !p.split('/').some((seg) => seg === '..' || seg === ''), {
    message: 'must be a relative path inside the repository',
  })
  .refine((p) => /\.(md|markdown|txt|rst)$/i.test(p), {
    message: 'must be a text changelog (.md, .markdown, .txt or .rst)',
  });

export const githubConfigSchema = z
  .object({
    owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
    repo: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
    include: z
      .array(z.enum(['releases', 'prs', 'changelog']))
      .min(1)
      .default(['releases', 'prs']),
    labels: z
      .object({
        include: z.array(z.string().min(1)).default([]),
        exclude: z.array(z.string().min(1)).default([]),
      })
      .default({ include: [], exclude: [] }),
    /** Allowlist: the only files this source may read. */
    changelogPaths: z.array(changelogPath).min(1).max(5).default(['CHANGELOG.md']),
    /** Branch or tag to read the changelog from; the default branch when unset. */
    changelogRef: z.string().min(1).max(200).optional(),
    includePrereleases: z.boolean().default(false),
    includeReleaseNotes: z.boolean().default(false),
    includePrBody: z.boolean().default(false),
    /** For GitHub Enterprise Server: https://HOST/api/v3 */
    apiBaseUrl: z.string().url().startsWith('https://').default('https://api.github.com'),
    maxPages: z.number().int().min(1).max(50).default(10),
  })
  .strict();
export type GitHubSourceConfig = z.output<typeof githubConfigSchema>;

interface GitHubLabel {
  name?: string;
}

interface GitHubPull {
  number: number;
  title: string;
  html_url: string;
  updated_at: string;
  merged_at: string | null;
  draft?: boolean;
  body?: string | null;
  labels?: GitHubLabel[];
  base?: { ref?: string };
}

interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  body?: string | null;
}

const MAX_CHANGELOG_BYTES = 1024 * 1024;

const inWindow = (iso: string | null | undefined, since: Date, until: Date): iso is string => {
  if (!iso) return false;
  const time = new Date(iso).getTime();
  return time >= since.getTime() && time < until.getTime();
};

export const githubSource = defineSource({
  id: 'github',
  description: 'Releases, merged pull requests and changelog sections of a GitHub repository.',
  configSchema: githubConfigSchema,
  secrets: [
    {
      name: 'token',
      required: false,
      description:
        'Fine-grained read-only token (Contents: read, Pull requests: read). Optional for public repositories.',
    },
  ],
  async collect({ config, since, until, secrets, signal, fetch, sleep }) {
    const client = new GitHubClient({
      baseUrl: config.apiBaseUrl,
      token: secrets.token,
      fetch,
      sleep,
      signal,
    });
    const repoPath = `repos/${config.owner}/${config.repo}`;
    const keyPrefix = `github:${config.owner}/${config.repo}`.toLowerCase();
    const signals: SignalInput[] = [];
    const warnings: SourceWarning[] = [];

    if (config.include.includes('releases')) {
      let url: string | undefined = client.url(`${repoPath}/releases`, { per_page: 100 });
      for (let page = 0; url && page < config.maxPages; page++) {
        const response: GitHubResponse<GitHubRelease[]> | undefined =
          await client.getJson<GitHubRelease[]>(url);
        if (!response) break;
        for (const release of response.data) {
          if (release.draft || (release.prerelease && !config.includePrereleases)) continue;
          if (!inWindow(release.published_at, since, until)) continue;
          const title =
            release.name && release.name !== release.tag_name
              ? `${release.tag_name}: ${release.name}`
              : release.tag_name;
          signals.push({
            source: 'github',
            externalKey: `${keyPrefix}:release:${release.id}`,
            kind: 'event',
            summary: `Released ${title}`,
            sourceUrl: release.html_url,
            observedAt: release.published_at,
            payload: {
              type: 'release',
              repository: `${config.owner}/${config.repo}`,
              tag: release.tag_name,
              name: release.name,
              prerelease: release.prerelease,
              ...(config.includeReleaseNotes && release.body
                ? { notes: stripMarkdownComments(release.body) }
                : {}),
            },
          });
        }
        // Releases come newest first; once a whole page predates the window, stop.
        const oldest = response.data.at(-1);
        if (!oldest || new Date(oldest.published_at ?? oldest.created_at) < since) break;
        url = response.next;
      }
    }

    if (config.include.includes('prs')) {
      const include = new Set(config.labels.include.map((l) => l.toLowerCase()));
      const exclude = new Set(config.labels.exclude.map((l) => l.toLowerCase()));
      let url: string | undefined = client.url(`${repoPath}/pulls`, {
        state: 'closed',
        sort: 'updated',
        direction: 'desc',
        per_page: 100,
      });
      for (let page = 0; url && page < config.maxPages; page++) {
        const response: GitHubResponse<GitHubPull[]> | undefined =
          await client.getJson<GitHubPull[]>(url);
        if (!response) break;
        for (const pull of response.data) {
          if (!inWindow(pull.merged_at, since, until)) continue;
          const labels = (pull.labels ?? [])
            .map((label) => label.name)
            .filter((name): name is string => typeof name === 'string');
          const lower = labels.map((l) => l.toLowerCase());
          if (include.size > 0 && !lower.some((l) => include.has(l))) continue;
          if (lower.some((l) => exclude.has(l))) continue;
          signals.push({
            source: 'github',
            externalKey: `${keyPrefix}:pr:${pull.number}`,
            kind: 'event',
            summary: `Merged pull request #${pull.number}: ${collapseWhitespace(pull.title)}`,
            sourceUrl: pull.html_url,
            observedAt: pull.merged_at,
            payload: {
              type: 'pull_request',
              repository: `${config.owner}/${config.repo}`,
              number: pull.number,
              title: pull.title,
              labels,
              mergedAt: pull.merged_at,
              ...(pull.base?.ref ? { baseBranch: pull.base.ref } : {}),
              ...(config.includePrBody && pull.body
                ? { body: stripMarkdownComments(pull.body) }
                : {}),
            },
          });
        }
        // Sorted by last update, newest first. A PR merged inside the window was updated
        // at or after its merge, so a page whose last item predates the window ends the scan.
        const oldest = response.data.at(-1);
        if (!oldest || new Date(oldest.updated_at) < since) break;
        url = response.next;
      }
    }

    if (config.include.includes('changelog')) {
      for (const path of config.changelogPaths) {
        const encoded = path.split('/').map(encodeURIComponent).join('/');
        const text = await client.getRaw(
          client.url(`${repoPath}/contents/${encoded}`, { ref: config.changelogRef }),
        );
        if (text === undefined) {
          warnings.push({ code: 'changelog_missing', message: `${path} not found.` });
          continue;
        }
        if (text.length > MAX_CHANGELOG_BYTES) {
          warnings.push({ code: 'changelog_too_large', message: `${path} is over 1 MB; skipped.` });
          continue;
        }
        const blobUrl = `https://github.com/${config.owner}/${config.repo}/blob/${encodeURIComponent(
          config.changelogRef ?? 'HEAD',
        )}/${encoded}`;
        for (const section of parseChangelog(text)) {
          if (!inWindow(section.date, since, until)) continue;
          const label = section.version ?? section.date.slice(0, 10);
          const firstLine = section.lines[0] ?? '';
          signals.push({
            source: 'github',
            externalKey: `${keyPrefix}:changelog:${path}:${label}`,
            kind: 'event',
            summary: `Changelog ${label}${firstLine ? `: ${firstLine}` : ''}`,
            sourceUrl: blobUrl,
            observedAt: section.date,
            payload: {
              type: 'changelog',
              repository: `${config.owner}/${config.repo}`,
              path,
              heading: section.heading,
              version: section.version ?? null,
              entries: section.lines.slice(0, 30),
            },
          });
        }
      }
    }

    return {
      signals,
      warnings,
      costs: [{ provider: 'github', unit: 'requests', units: client.requests, usd: 0 }],
    };
  },
});

function stripMarkdownComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim();
}

export interface ChangelogSection {
  heading: string;
  version: string | undefined;
  /** ISO date-time at 00:00 UTC of the date in the heading. */
  date: string;
  /** Non-empty lines of the section, list markers removed. */
  lines: string[];
}

const DATE_IN_HEADING = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const VERSION_IN_HEADING = /\[?v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\]?/;

/**
 * Sections of a Keep a Changelog style file: a heading (levels 1-3) with a date,
 * e.g. `## [1.4.0] - 2026-12-10` or `## 1.4.0 (2026-12-10)`. Headings without a
 * date ("Unreleased") are skipped: a signal needs the day it happened.
 */
export function parseChangelog(text: string): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let current: (ChangelogSection & { level: number }) | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const heading = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(rawLine);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      if (current && level <= current.level) {
        sections.push(current);
        current = undefined;
      }
      const date = DATE_IN_HEADING.exec(heading[2]);
      if (!current && date) {
        const iso = `${date[1]}-${date[2]}-${date[3]}T00:00:00.000Z`;
        if (!Number.isNaN(new Date(iso).getTime())) {
          current = {
            level,
            heading: heading[2],
            version: VERSION_IN_HEADING.exec(heading[2].replace(DATE_IN_HEADING, ''))?.[1],
            date: iso,
            lines: [],
          };
        }
        continue;
      }
    }
    if (!current) continue;
    const line = collapseWhitespace(rawLine.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''));
    if (line && !/^#{1,6}\s/.test(rawLine)) current.lines.push(line);
  }
  if (current) sections.push(current);
  return sections.map(({ heading, version, date, lines }) => ({ heading, version, date, lines }));
}
