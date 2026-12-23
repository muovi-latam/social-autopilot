/**
 * Minimal GitHub REST client for the repository source: GET only, serial requests,
 * Link-header pagination and the documented rate-limit rules.
 *
 * - Pagination (Link header, rel="next"):
 *   https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
 * - Rate limits (403/429; retry-after; x-ratelimit-remaining 0 → wait until x-ratelimit-reset,
 *   in UTC epoch seconds; otherwise wait at least a minute, backing off exponentially):
 *   https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 *   https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
 * - Media types and API version header:
 *   https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api
 */

/** Fields this source reads are unchanged by the 2026-03-10 breaking changes:
 * https://docs.github.com/en/rest/about-the-rest-api/breaking-changes */
export const GITHUB_API_VERSION = '2026-03-10';

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

/** The wait GitHub asks for is longer than this run is willing to block; retry the run later. */
export class GitHubRateLimitError extends GitHubApiError {
  constructor(
    status: number,
    readonly retryAt: Date,
  ) {
    super(status, `GitHub rate limit; retry after ${retryAt.toISOString()}`);
    this.name = 'GitHubRateLimitError';
  }
}

export interface GitHubClientOptions {
  baseUrl: string;
  token?: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
  now?: () => number;
  /** Longest single wait for a rate limit before giving up with GitHubRateLimitError. */
  maxWaitMs?: number;
  maxRetries?: number;
}

export interface GitHubResponse<T> {
  data: T;
  next: string | undefined;
}

const SECONDARY_LIMIT_MIN_WAIT_MS = 60_000;

export function parseNextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="?([^";]+)"?/.exec(part.trim());
    if (match?.[2]?.split(/\s+/).includes('next')) return match[1];
  }
  return undefined;
}

export class GitHubClient {
  /** Requests sent, retries included; reported as the run's cost units. */
  requests = 0;

  private readonly now: () => number;
  private readonly maxWaitMs: number;
  private readonly maxRetries: number;

  constructor(private readonly options: GitHubClientOptions) {
    this.now = options.now ?? Date.now;
    this.maxWaitMs = options.maxWaitMs ?? 5 * 60_000;
    this.maxRetries = options.maxRetries ?? 3;
  }

  url(path: string, query: Record<string, string | number | undefined> = {}): string {
    const url = new URL(path.replace(/^\//, ''), this.options.baseUrl.replace(/\/?$/, '/'));
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** GET JSON. Returns undefined on 404 so callers can treat a missing file as optional. */
  async getJson<T>(url: string): Promise<GitHubResponse<T> | undefined> {
    const response = await this.send(url, 'application/vnd.github+json');
    if (!response) return undefined;
    return {
      data: (await response.json()) as T,
      next: parseNextLink(response.headers.get('link')),
    };
  }

  /** GET the raw bytes of a file as text (contents API with the raw media type). */
  async getRaw(url: string): Promise<string | undefined> {
    const response = await this.send(url, 'application/vnd.github.raw+json');
    return response ? await response.text() : undefined;
  }

  private async send(url: string, accept: string): Promise<Response | undefined> {
    if (!url.startsWith(this.options.baseUrl.replace(/\/?$/, '/'))) {
      // A Link header pointing elsewhere must never receive the token.
      throw new GitHubApiError(0, 'Refusing to follow a link outside the configured API base URL');
    }
    const headers: Record<string, string> = {
      accept,
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': 'social-autopilot-sources',
    };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;

    for (let attempt = 0; ; attempt++) {
      this.options.signal.throwIfAborted();
      this.requests++;
      const response = await this.options.fetch(url, {
        headers,
        signal: this.options.signal,
        redirect: 'error',
      });
      if (response.ok) return response;
      if (response.status === 404) return undefined;

      const wait = this.retryWait(response, attempt);
      if (wait === undefined) {
        throw new GitHubApiError(
          response.status,
          `GitHub API ${response.status} for ${redact(url)}`,
        );
      }
      if (attempt >= this.maxRetries || wait > this.maxWaitMs) {
        throw new GitHubRateLimitError(response.status, new Date(this.now() + wait));
      }
      await response.body?.cancel();
      await this.options.sleep(wait);
    }
  }

  /** Milliseconds to wait before retrying, or undefined when the error is not retryable. */
  private retryWait(response: Response, attempt: number): number | undefined {
    const { status, headers } = response;
    if (status >= 500) return 1000 * 2 ** attempt;
    if (status !== 403 && status !== 429) return undefined;

    const retryAfter = headers.get('retry-after');
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;

    if (headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(headers.get('x-ratelimit-reset'));
      if (Number.isFinite(reset) && reset > 0) {
        return Math.max(0, reset * 1000 - this.now()) + 1000;
      }
    }
    // A 403 without rate-limit headers is a permission problem, not a limit.
    if (status === 403 && headers.get('x-ratelimit-remaining') === null) return undefined;
    return SECONDARY_LIMIT_MIN_WAIT_MS * 2 ** attempt;
  }
}

function redact(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}
