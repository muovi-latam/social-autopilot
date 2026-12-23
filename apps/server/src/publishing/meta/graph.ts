import { describeError, redactSecrets } from '../redact.js';

/**
 * A minimal Graph API client: `fetch` only, every call pinned to one version
 * (META_GRAPH_VERSION, default v27.0), tokens sent in the form body of POSTs and never put in
 * an error message.
 *
 * Checked on 2026-12-23 against Meta's documentation:
 * - Versions: v27.0 is the latest, introduced 2026-11-04
 *   (https://developers.facebook.com/docs/graph-api/changelog).
 * - Error shape `{ error: { message, type, code, error_subcode, fbtrace_id } }` and the codes:
 *   1 and 2 (temporary, retry), 4 and 17 (throttled, retry), 341 (limit reached, retry), 10
 *   and 200–299 (permission), 190 and 102 (token expired or revoked), 368 (blocked for a policy
 *   violation), 506 (duplicate post)
 *   (https://developers.facebook.com/docs/graph-api/guides/error-handling).
 * - Rate-limit codes 4, 17, 32, 613 and the Business Use Case codes 80001 (Pages) and 80002
 *   (Instagram) (https://developers.facebook.com/docs/graph-api/overview/rate-limiting).
 *
 * Retry policy: rate limits, temporary errors, HTTP 5xx and network failures are transient and
 * retried with backoff; permission, token and policy errors (368 included, although Meta says
 * "wait and retry": a policy block is not something to hammer) and anything else are permanent.
 */

export const GRAPH_HOST = 'https://graph.facebook.com';
/** Video uploads to a Page go to this host (https://developers.facebook.com/docs/video-api/guides/publishing). */
export const GRAPH_VIDEO_HOST = 'https://graph-video.facebook.com';

const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 613, 80001, 80002]);
const TOKEN_CODES = new Set([102, 190]);
const PERMISSION_CODES = new Set([10]);

export type GraphErrorKind = 'transient' | 'token' | 'permission' | 'policy' | 'permanent';

export class GraphError extends Error {
  constructor(
    message: string,
    readonly kind: GraphErrorKind,
    readonly details: {
      status: number | null;
      code: number | null;
      subcode: number | null;
      /** Whether the call may have been carried out (a timeout or a 5xx on a create call). */
      ambiguous: boolean;
    },
  ) {
    super(redactSecrets(message));
    this.name = 'GraphError';
  }
  get transient() {
    return this.kind === 'transient';
  }
}

export function classify(code: number | null, status: number | null): GraphErrorKind {
  if (code !== null) {
    if (TRANSIENT_CODES.has(code)) return 'transient';
    if (TOKEN_CODES.has(code)) return 'token';
    if (PERMISSION_CODES.has(code) || (code >= 200 && code <= 299)) return 'permission';
    if (code === 368) return 'policy';
  }
  if (status !== null && status >= 500) return 'transient';
  if (status === 429) return 'transient';
  return 'permanent';
}

export interface GraphClientOptions {
  version: string;
  fetch?: typeof fetch;
  /** Per call; a slow upload of a video by URL is the longest. */
  timeoutMs?: number;
}

export type GraphParams = Record<string, string | number | boolean | undefined>;

export interface GraphClient {
  readonly version: string;
  get<T>(path: string, params: GraphParams, token: string | null): Promise<T>;
  post<T>(
    path: string,
    params: GraphParams,
    token: string,
    options?: { host?: string },
  ): Promise<T>;
  /** An absolute URL on a Facebook host (the login dialog). */
  url(path: string, params: GraphParams, host?: string): string;
}

const toSearch = (params: GraphParams) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search;
};

export function createGraphClient(options: GraphClientOptions): GraphClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const version = options.version;
  const path = (p: string) => `/${version}/${p.replace(/^\/+/, '')}`;

  async function call<T>(
    method: 'GET' | 'POST',
    url: string,
    body: URLSearchParams | null,
  ): Promise<T> {
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        ...(body ? { body, headers: { 'content-type': 'application/x-www-form-urlencoded' } } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GraphError(
        `network error calling the Graph API: ${describeError(error)}`,
        'transient',
        {
          status: null,
          code: null,
          subcode: null,
          ambiguous: method === 'POST',
        },
      );
    }
    const text = await response.text().catch(() => '');
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const error = (parsed as { error?: Record<string, unknown> } | null)?.error;
    if (!response.ok || error) {
      const code = typeof error?.code === 'number' ? error.code : null;
      const subcode = typeof error?.error_subcode === 'number' ? error.error_subcode : null;
      const kind = classify(code, response.status);
      const message =
        typeof error?.message === 'string'
          ? error.message
          : `HTTP ${response.status} from the Graph API`;
      throw new GraphError(
        `Graph API ${response.status}${code !== null ? ` code ${code}` : ''}${subcode !== null ? `/${subcode}` : ''}: ${message}`,
        kind,
        {
          status: response.status,
          code,
          subcode,
          ambiguous: method === 'POST' && response.status >= 500,
        },
      );
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new GraphError('the Graph API returned no JSON object', 'transient', {
        status: response.status,
        code: null,
        subcode: null,
        ambiguous: method === 'POST',
      });
    }
    return parsed as T;
  }

  return {
    version,
    get(p, params, token) {
      const search = toSearch({ ...params, ...(token ? { access_token: token } : {}) });
      return call('GET', `${GRAPH_HOST}${path(p)}?${search}`, null);
    },
    post(p, params, token, postOptions = {}) {
      const body = toSearch({ ...params, access_token: token });
      return call('POST', `${postOptions.host ?? GRAPH_HOST}${path(p)}`, body);
    },
    url(p, params, host = 'https://www.facebook.com') {
      return `${host}${path(p)}?${toSearch(params)}`;
    },
  };
}
