import { GraphError } from '../meta/graph.js';
import type { GraphErrorKind } from '../meta/graph.js';
import { describeError } from '../redact.js';

/**
 * A minimal HTTP client for the own YouTube, LinkedIn and X apps (issue #46, part C): `fetch`
 * only, a timeout on every call, tokens only ever in headers or form bodies, and every refusal
 * turned into the same error the Meta publisher already handles (`GraphError` and its kinds),
 * so retries, backoff and "the token was refused" work exactly as they do for Meta.
 *
 * How an answer is classified (each platform's own error pages, checked 2026-12-23):
 * - 401: the token is expired or revoked → `token` (LinkedIn: "If you make an API call using
 *   an invalid token, you will receive a "401 Unauthorized" response",
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow-native).
 * - 429, 5xx, network failures → `transient`: retried with backoff (YouTube's resumable upload
 *   guide: retry 500, 502, 503 and 504 with exponential backoff,
 *   https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol; X answers
 *   429 with a `retry-after` header, https://docs.x.com/x-api/fundamentals/rate-limits).
 * - 403 with a quota or rate reason in Google's error body (`quotaExceeded`,
 *   `rateLimitExceeded`, `userRateLimitExceeded`, `uploadRateLimitExceeded`) → `transient`:
 *   the daily upload quota comes back the next day. Any other 403 → `permission`.
 * - An OAuth token endpoint's `invalid_grant` (RFC 6749 §5.2: the grant or refresh token "is
 *   invalid, expired, revoked") → `token`.
 * - Anything else → `permanent`.
 */

export type HttpBody = string | Buffer | Uint8Array | URLSearchParams | FormData | null;

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT';
  url: string;
  headers?: Record<string, string>;
  body?: HttpBody;
  /** A JSON body; sets the content type. */
  json?: unknown;
  /** Sent as `Authorization: Bearer …`. */
  bearer?: string | null;
  /** Statuses that are an answer, not an error (308 of a resumable upload…). */
  accept?: readonly number[];
  /** Longer for uploads. */
  timeoutMs?: number;
  /** What the call is, for error messages ("the YouTube upload"). */
  what: string;
}

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Headers;
  /** The parsed JSON body, or null when there is none. */
  body: T | null;
}

export interface AppHttp {
  request<T = unknown>(input: HttpRequest): Promise<HttpResponse<T>>;
}

const QUOTA_REASONS = new Set([
  'quotaExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'uploadRateLimitExceeded',
  'dailyLimitExceeded',
]);

/** The platform's own words, from the error shapes Google, LinkedIn, X and OAuth use. */
function errorFacts(body: unknown): { message: string | null; reason: string | null } {
  if (!body || typeof body !== 'object') return { message: null, reason: null };
  const b = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
  // OAuth (RFC 6749 §5.2): { error, error_description }
  if (typeof b.error === 'string') {
    return { message: str(b.error_description) ?? b.error, reason: b.error };
  }
  // Google: { error: { code, message, errors: [{ reason }] } }
  if (b.error && typeof b.error === 'object') {
    const e = b.error as { message?: unknown; errors?: { reason?: unknown }[]; status?: unknown };
    return { message: str(e.message), reason: str(e.errors?.[0]?.reason) ?? str(e.status) };
  }
  // X: { title, detail, type } or { errors: [{ message }] }; LinkedIn: { message, serviceErrorCode }
  const xErrors = Array.isArray(b.errors) ? (b.errors as { message?: unknown }[]) : [];
  return {
    message: str(b.detail) ?? str(b.message) ?? str(xErrors[0]?.message) ?? str(b.title),
    reason:
      str(b.type) ?? (typeof b.serviceErrorCode === 'number' ? String(b.serviceErrorCode) : null),
  };
}

export function classifyHttp(status: number, reason: string | null): GraphErrorKind {
  if (reason === 'invalid_grant') return 'token';
  if (status === 401) return 'token';
  if (status === 429 || status >= 500) return 'transient';
  if (status === 403) return reason && QUOTA_REASONS.has(reason) ? 'transient' : 'permission';
  return 'permanent';
}

export const httpError = (
  message: string,
  kind: GraphErrorKind,
  status: number | null = null,
  ambiguous = false,
) => new GraphError(message, kind, { status, code: null, subcode: null, ambiguous });

export function createAppHttp(options: { fetch?: typeof fetch; timeoutMs?: number } = {}): AppHttp {
  const doFetch = options.fetch ?? fetch;
  const defaultTimeout = options.timeoutMs ?? 60_000;
  return {
    async request<T>(input: HttpRequest): Promise<HttpResponse<T>> {
      const headers: Record<string, string> = { ...(input.headers ?? {}) };
      let body: HttpBody | undefined = input.body ?? undefined;
      if (input.json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(input.json);
      }
      if (input.bearer) headers.authorization = `Bearer ${input.bearer}`;
      const creates = input.method !== 'GET';
      let response: Response;
      try {
        response = await doFetch(input.url, {
          method: input.method,
          headers,
          ...(body !== undefined && body !== null
            ? { body: body as NonNullable<RequestInit['body']> }
            : {}),
          signal: AbortSignal.timeout(input.timeoutMs ?? defaultTimeout),
        });
      } catch (error) {
        throw httpError(
          `${input.what}: network error: ${describeError(error)}`,
          'transient',
          null,
          creates,
        );
      }
      const text = await response.text().catch(() => '');
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok && !(input.accept ?? []).includes(response.status)) {
        const facts = errorFacts(parsed);
        const kind = classifyHttp(response.status, facts.reason);
        throw httpError(
          `${input.what}: HTTP ${response.status}${facts.reason ? ` ${facts.reason}` : ''}${facts.message ? `: ${facts.message}` : ''}`,
          kind,
          response.status,
          creates && response.status >= 500,
        );
      }
      return { status: response.status, headers: response.headers, body: parsed as T | null };
    },
  };
}

/**
 * `Authorization: Basic base64(id:secret)`: X's confidential clients "use a basic
 * authentication scheme for generating an authorization header with base64 encoding" of the
 * Client ID and Client Secret
 * (https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/user-access-token).
 */
export const basicAuth = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
