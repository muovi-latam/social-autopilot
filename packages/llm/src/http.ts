import {
  AuthError,
  DeadlineError,
  InvalidRequestError,
  InvalidResponseError,
  type LlmError,
  QuotaError,
  RateLimitError,
  ServerError,
} from './errors.js';
import type { FetchLike, Provider } from './types.js';

export interface PostJsonOptions {
  provider: Provider;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  fetch: FetchLike;
  /** Aborts the request when the call's deadline passes. */
  signal: AbortSignal;
}

const MAX_MESSAGE = 500;

/** POSTs JSON and returns the parsed body, or throws a typed LlmError. */
export async function postJson(options: PostJsonOptions): Promise<unknown> {
  const { provider, signal } = options;
  let response: Response;
  try {
    response = await options.fetch(options.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify(options.body),
      signal,
    });
  } catch (error) {
    if (signal.aborted) {
      throw new DeadlineError(`${provider}: the call's deadline passed before a response`, {
        provider,
        cause: error,
      });
    }
    throw new ServerError(`${provider}: network error: ${describe(error)}`, {
      provider,
      cause: error,
    });
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (signal.aborted) {
      throw new DeadlineError(
        `${provider}: the call's deadline passed while reading the response`,
        {
          provider,
          status: response.status,
          cause: error,
        },
      );
    }
    throw new ServerError(`${provider}: could not read the response: ${describe(error)}`, {
      provider,
      status: response.status,
      cause: error,
    });
  }

  if (!response.ok) throw mapHttpError(provider, response, text);

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new InvalidResponseError(`${provider}: response is not JSON`, {
      provider,
      status: response.status,
      requestId: requestIdOf(response.headers),
      cause: error,
    });
  }
}

/** Maps a non-2xx response to the error class the retry policy acts on. */
export function mapHttpError(provider: Provider, response: Response, body: string): LlmError {
  const status = response.status;
  const requestId = requestIdOf(response.headers);
  const detail = errorDetail(body);
  const message = `${provider}: HTTP ${status}${detail.kind ? ` ${detail.kind}` : ''}: ${detail.message}`;
  const base = { provider, status, requestId };

  if (status === 401 || status === 403) return new AuthError(message, base);
  if (status === 402) return new QuotaError(message, base);
  if (status === 429) {
    // OpenAI reports exhausted credit as a 429 with this code; retrying cannot fix it.
    if (detail.kind === 'insufficient_quota') return new QuotaError(message, base);
    return new RateLimitError(message, {
      ...base,
      retryAfterMs: parseRetryAfter(response.headers),
    });
  }
  if (status === 408 || status >= 500) {
    const shouldRetry = response.headers.get('x-should-retry');
    return new ServerError(message, { ...base, retryable: shouldRetry !== 'false' });
  }
  return new InvalidRequestError(message, base);
}

/**
 * Milliseconds to wait from `retry-after-ms`, or `retry-after` as seconds or an HTTP date.
 * Undefined when the provider sent neither.
 */
export function parseRetryAfter(headers: Headers, now: number = Date.now()): number | undefined {
  const ms = headers.get('retry-after-ms');
  if (ms !== null && ms.trim() !== '' && Number.isFinite(Number(ms))) {
    return Math.max(0, Number(ms));
  }
  const value = headers.get('retry-after');
  if (value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

function requestIdOf(headers: Headers): string | undefined {
  return headers.get('request-id') ?? headers.get('x-request-id') ?? undefined;
}

/**
 * Pulls `{ kind, message }` out of the three providers' error bodies:
 * Anthropic `{ type: 'error', error: { type, message } }`, OpenAI
 * `{ error: { message, type, code } }`, Google `{ error: { code, message, status } }`.
 */
function errorDetail(body: string): { kind?: string; message: string } {
  try {
    const parsed = JSON.parse(body) as { error?: Record<string, unknown> };
    const error = parsed.error;
    if (error && typeof error === 'object') {
      const message = typeof error.message === 'string' ? error.message : body;
      const kind = [error.code, error.type, error.status].find(
        (v): v is string => typeof v === 'string',
      );
      return { kind, message: truncate(message) };
    }
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return { message: truncate(body.trim() || '(empty body)') };
}

function truncate(value: string): string {
  return value.length > MAX_MESSAGE ? `${value.slice(0, MAX_MESSAGE)}…` : value;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
