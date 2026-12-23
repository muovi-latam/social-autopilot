// Fetching generated media from the URL a provider returned. Every download is checked: https
// only, a host on the adapter's allowlist (the provider's own media hosts, plus any configured),
// a size cap enforced while reading, and a content type of the expected kind. Redirects are
// followed by hand so each hop is checked the same way, and auth headers go only to the hosts
// that need them.

import { Buffer } from 'node:buffer';
import { DeadlineError, MediaDownloadError, ServerError } from '../errors.js';
import { readCapped } from '../http.js';
import type { FetchLike, GeneratedMedia, Provider } from '../types.js';

export type MediaKind = 'image' | 'video' | 'audio';

/** Size caps per kind, in bytes. */
export const DEFAULT_MAX_BYTES: Record<MediaKind, number> = {
  image: 25 * 1024 * 1024,
  video: 200 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
};

export interface DownloadPolicy {
  /** `cdn.example.com` matches that host only; `*.example.com` matches its subdomains. */
  allowedHosts: readonly string[];
  maxBytes?: Partial<Record<MediaKind, number>>;
  /** Headers sent only to `authHosts` (e.g. Replicate's delivery host wants the API token). */
  authHeaders?: Record<string, string>;
  authHosts?: readonly string[];
}

/** Matches a host against `host` or `*.suffix` patterns, case-insensitively. */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((raw) => {
    const p = raw.toLowerCase();
    if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
    return h === p;
  });
}

const MAX_REDIRECTS = 3;

/** Raw output as a provider reports it, before it is turned into GeneratedMedia. */
export interface RawOutput {
  url?: string;
  /** Base64 bytes, when the provider sends them inline. */
  data?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export interface MaterializeOptions {
  provider: Provider;
  kind: MediaKind;
  policy: DownloadPolicy;
  fetch: FetchLike;
  signal: AbortSignal;
}

/** Turns a provider output (inline bytes, a data: URL or a download URL) into checked bytes. */
export async function materialize(
  raw: RawOutput,
  options: MaterializeOptions,
): Promise<GeneratedMedia> {
  const { provider, kind } = options;
  const cap = options.policy.maxBytes?.[kind] ?? DEFAULT_MAX_BYTES[kind];
  const extra = {
    ...(raw.width !== undefined ? { width: raw.width } : {}),
    ...(raw.height !== undefined ? { height: raw.height } : {}),
    ...(raw.durationSeconds !== undefined ? { durationSeconds: raw.durationSeconds } : {}),
  };
  if (raw.data !== undefined) {
    const mimeType = checkType(provider, kind, raw.mimeType);
    checkSize(provider, Buffer.byteLength(raw.data, 'base64'), cap);
    return { mimeType, data: raw.data, ...extra };
  }
  if (raw.url === undefined) {
    throw new MediaDownloadError(`${provider}: the output has neither data nor a URL`, {
      provider,
    });
  }
  if (raw.url.startsWith('data:')) {
    const parsed = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(raw.url);
    if (!parsed || !parsed[2]) {
      throw new MediaDownloadError(`${provider}: unsupported data URL`, { provider });
    }
    const data = parsed[3] ?? '';
    const mimeType = checkType(provider, kind, parsed[1]);
    checkSize(provider, Buffer.byteLength(data, 'base64'), cap);
    return { mimeType, data, ...extra };
  }
  const downloaded = await downloadMedia({ ...options, url: raw.url, maxBytes: cap });
  return { ...downloaded, sourceUrl: raw.url, ...extra };
}

export async function downloadMedia(options: {
  provider: Provider;
  kind: MediaKind;
  url: string;
  maxBytes: number;
  policy: DownloadPolicy;
  fetch: FetchLike;
  signal: AbortSignal;
}): Promise<{ mimeType: string; data: string }> {
  const { provider, policy, signal } = options;
  let url = checkUrl(provider, options.url, policy.allowedHosts);
  for (let hop = 0; ; hop++) {
    const auth = policy.authHeaders && hostAllowed(url.hostname, policy.authHosts ?? []);
    let response: Response;
    try {
      response = await options.fetch(url.toString(), {
        method: 'GET',
        headers: auth ? { ...policy.authHeaders } : {},
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new DeadlineError(`${provider}: deadline passed while downloading media`, {
          provider,
          cause: error,
        });
      }
      throw new ServerError(`${provider}: media download failed: ${String(error)}`, {
        provider,
        cause: error,
      });
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop >= MAX_REDIRECTS) {
        throw new MediaDownloadError(`${provider}: too many or empty redirects downloading media`, {
          provider,
          status: response.status,
        });
      }
      url = checkUrl(provider, new URL(location, url).toString(), policy.allowedHosts);
      continue;
    }
    if (!response.ok) {
      throw new (response.status >= 500 ? ServerError : MediaDownloadError)(
        `${provider}: media download answered HTTP ${response.status}`,
        { provider, status: response.status },
      );
    }
    const mimeType = checkType(provider, options.kind, response.headers.get('content-type'));
    const bytes = await readCapped(response, options.maxBytes, provider);
    return { mimeType, data: Buffer.from(bytes).toString('base64') };
  }
}

function checkUrl(provider: Provider, raw: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MediaDownloadError(`${provider}: media URL is not a valid URL`, { provider });
  }
  if (url.protocol !== 'https:') {
    throw new MediaDownloadError(`${provider}: media URL is not https (${url.protocol})`, {
      provider,
    });
  }
  if (url.username || url.password) {
    throw new MediaDownloadError(`${provider}: media URL carries credentials`, { provider });
  }
  if (!hostAllowed(url.hostname, allowedHosts)) {
    throw new MediaDownloadError(
      `${provider}: media host ${url.hostname} is not one this provider serves media from; ` +
        'add it to downloadHosts in the models config if it is expected',
      { provider },
    );
  }
  return url;
}

function checkType(provider: Provider, kind: MediaKind, contentType: string | null | undefined) {
  const mimeType = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mimeType.startsWith(`${kind}/`)) {
    throw new MediaDownloadError(
      `${provider}: expected ${kind}/*, got ${mimeType || 'no content type'}`,
      { provider },
    );
  }
  return mimeType;
}

function checkSize(provider: Provider, bytes: number, cap: number) {
  if (bytes > cap) {
    throw new MediaDownloadError(
      `${provider}: the file is ${bytes} bytes, over the ${cap}-byte cap`,
      {
        provider,
      },
    );
  }
}
