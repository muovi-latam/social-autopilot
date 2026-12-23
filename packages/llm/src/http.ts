import {
  AuthError,
  ContentPolicyError,
  DeadlineError,
  InvalidRequestError,
  InvalidResponseError,
  type LlmError,
  MediaDownloadError,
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
  /** Error kinds (codes or types in the error body) that mean a content-policy refusal. */
  contentPolicy?: ReadonlySet<string>;
}

export interface RequestOptions extends Omit<PostJsonOptions, 'body'> {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** JSON body; left out of the request when undefined. */
  body?: unknown;
}

const MAX_MESSAGE = 500;

/** POSTs JSON and returns the parsed body, or throws a typed LlmError. */
export async function postJson(options: PostJsonOptions): Promise<unknown> {
  return requestJson({ ...options, method: 'POST' });
}

/** Sends a request and returns the parsed JSON body (null for an empty body), or throws. */
export async function requestJson(options: RequestOptions): Promise<unknown> {
  const { provider } = options;
  const { response, text } = await send(options, (r) => r.text());
  if (text.trim() === '') return null;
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

/**
 * Sends a request whose successful answer is a file (speech audio, for one). Refuses a body over
 * `maxBytes`. Error responses are still parsed as JSON error bodies.
 */
export async function requestBytes(
  options: RequestOptions & { maxBytes: number },
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const { provider } = options;
  const { response, text: bytes } = await send(options, (r) =>
    readCapped(r, options.maxBytes, provider),
  );
  return { bytes, contentType: response.headers.get('content-type') };
}

async function send<T>(
  options: RequestOptions,
  read: (response: Response) => Promise<T>,
): Promise<{ response: Response; text: T }> {
  const { provider, signal } = options;
  let response: Response;
  try {
    response = await options.fetch(options.url, {
      method: options.method,
      headers:
        options.body === undefined
          ? options.headers
          : { 'content-type': 'application/json', ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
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

  if (!response.ok) {
    let body = '';
    try {
      body = await response.text();
    } catch {
      // An unreadable error body still maps by status.
    }
    throw mapHttpError(provider, response, body, options.contentPolicy);
  }

  try {
    return { response, text: await read(response) };
  } catch (error) {
    if (error instanceof MediaDownloadError) throw error;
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
}

/**
 * Reads a response body into memory, refusing it as soon as it passes `maxBytes` (by the declared
 * content-length first, then by what actually arrives).
 */
export async function readCapped(
  response: Response,
  maxBytes: number,
  provider: Provider,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MediaDownloadError(
      `${provider}: the file is ${declared} bytes, over the ${maxBytes}-byte cap`,
      { provider },
    );
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new MediaDownloadError(`${provider}: the file passed the ${maxBytes}-byte cap`, {
        provider,
      });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Maps a non-2xx response to the error class the retry policy acts on. */
export function mapHttpError(
  provider: Provider,
  response: Response,
  body: string,
  contentPolicy?: ReadonlySet<string>,
): LlmError {
  const status = response.status;
  const requestId = requestIdOf(response.headers);
  const detail = errorDetail(body);
  const message = `${provider}: HTTP ${status}${detail.kind ? ` ${detail.kind}` : ''}: ${detail.message}`;
  const base = { provider, status, requestId };

  if (contentPolicy && status < 500 && detail.kinds.some((k) => contentPolicy.has(k))) {
    return new ContentPolicyError(message, base);
  }
  if (status === 401 || status === 403) return new AuthError(message, base);
  if (status === 402) return new QuotaError(message, base);
  if (status === 429) {
    // OpenAI reports exhausted credit as a 429 with this code, Gemini a used-up daily quota;
    // retrying cannot fix either.
    if (detail.kinds.some((k) => QUOTA_KINDS.has(k))) return new QuotaError(message, base);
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

export function requestIdOf(headers: Headers): string | undefined {
  return headers.get('request-id') ?? headers.get('x-request-id') ?? undefined;
}

const QUOTA_KINDS = new Set(['insufficient_quota', 'quota_exceeded']);

/**
 * Pulls the error kinds and a message out of the providers' error bodies:
 * Anthropic `{ type: 'error', error: { type, message } }`, OpenAI `{ error: { message, type, code } }`,
 * Google `{ error: { code, message, status } }`, Runway `{ error: 'message' }`, ElevenLabs
 * `{ detail: { type, code, message } }`, fal `{ detail: [{ type, msg }] }` or
 * `{ detail: 'message', error_type }`, Replicate `{ title, detail, status }`.
 * `kind` is the first of the kinds (code before type before status).
 */
export function errorDetail(body: string): { kind?: string; kinds: string[]; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return { kinds: [], message: truncate(body.trim() || '(empty body)') };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kinds: [], message: truncate(body.trim() || '(empty body)') };
  }
  const root = parsed as Record<string, unknown>;
  const kinds: string[] = [];
  const messages: string[] = [];
  const take = (obj: Record<string, unknown>) => {
    for (const key of ['code', 'type', 'status', 'error_type']) {
      const v = obj[key];
      if (typeof v === 'string' && v !== 'error') kinds.push(v);
    }
    for (const key of ['message', 'msg']) {
      if (typeof obj[key] === 'string') messages.push(obj[key]);
    }
  };
  const error = root.error;
  if (typeof error === 'string') messages.push(error);
  else if (error && typeof error === 'object') take(error as Record<string, unknown>);
  const detail = root.detail;
  if (typeof detail === 'string') messages.push(detail);
  else if (Array.isArray(detail)) {
    for (const item of detail) if (item && typeof item === 'object') take(item);
  } else if (detail && typeof detail === 'object') take(detail as Record<string, unknown>);
  if (typeof root.error_type === 'string') kinds.push(root.error_type);
  if (typeof root.title === 'string' && messages.length === 0) messages.push(root.title);
  if (typeof root.type === 'string' && root.type !== 'error') kinds.push(root.type);
  const message = messages.length > 0 ? messages.join('; ') : body;
  return { ...(kinds[0] ? { kind: kinds[0] } : {}), kinds, message: truncate(message) };
}

function truncate(value: string): string {
  return value.length > MAX_MESSAGE ? `${value.slice(0, MAX_MESSAGE)}…` : value;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
