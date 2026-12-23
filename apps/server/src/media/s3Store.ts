import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { SigV4Credentials } from './sigv4.js';
import { EMPTY_SHA256, presignUrl, sha256Hex, signHeaders, uriEncode } from './sigv4.js';
import type { MediaStore, StoredFile } from './store.js';
import { MediaStoreError, assertKey } from './store.js';

export interface S3StoreOptions {
  /** `https://s3.us-east-1.amazonaws.com`, `https://<account>.r2.cloudflarestorage.com`, MinIO… */
  endpoint: string;
  bucket: string;
  region: string;
  credentials: SigV4Credentials;
  /** `true`: `endpoint/bucket/key` (MinIO, R2). `false`: `bucket.endpoint/key` (AWS). */
  pathStyle: boolean;
  /** Prepended to every key, e.g. `social-autopilot/`. */
  prefix?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/**
 * The library in S3-compatible object storage, with `fetch` and the SigV4 signer in sigv4.ts:
 * no SDK. Payloads are signed (their SHA-256 is sent and checked by the store).
 */
export function createS3MediaStore(options: S3StoreOptions): MediaStore {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new MediaStoreError(`S3_ENDPOINT must be an http(s) URL: ${options.endpoint}`);
  }
  const scope = { region: options.region, service: 's3' };
  const prefix = options.prefix ?? '';
  if (prefix && !/^([a-z0-9._-]+\/)+$/.test(prefix)) {
    throw new MediaStoreError(`S3_PREFIX must be path segments ending in "/": ${prefix}`);
  }

  const urlOf = (key: string): URL => {
    const objectKey = `${prefix}${assertKey(key)}`;
    const url = new URL(endpoint.toString());
    const basePath = url.pathname.replace(/\/+$/, '');
    if (options.pathStyle) {
      url.pathname = `${basePath}/${uriEncode(options.bucket)}/${uriEncode(objectKey, true)}`;
    } else {
      url.host = `${options.bucket}.${url.host}`;
      url.pathname = `${basePath}/${uriEncode(objectKey, true)}`;
    }
    return url;
  };

  const send = async (
    method: string,
    key: string,
    body?: Buffer,
    extraHeaders: Record<string, string> = {},
  ) => {
    const url = urlOf(key);
    const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;
    const headers = signHeaders({
      method,
      url,
      payloadHash,
      date: now(),
      scope,
      credentials: options.credentials,
      extraHeaders,
    });
    return doFetch(url, {
      method,
      headers,
      ...(body ? { body: new Uint8Array(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
  };

  const fail = async (what: string, response: Response) => {
    const text = (await response.text().catch(() => '')).slice(0, 300);
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
    return new MediaStoreError(
      `S3 ${what} failed: HTTP ${response.status}${code ? ` ${code}` : ''}`,
    );
  };

  return {
    kind: 's3',
    async put(key, body, contentType) {
      const response = await send('PUT', key, body, { 'content-type': contentType });
      if (!response.ok) throw await fail(`PUT ${key}`, response);
      await response.body?.cancel();
    },
    async get(key, range): Promise<StoredFile | null> {
      const response = await send(
        'GET',
        key,
        undefined,
        range ? { range: `bytes=${range.start}-${range.end ?? ''}` } : {},
      );
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok || !response.body) throw await fail(`GET ${key}`, response);
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream);
      // 206: `content-range: bytes 0-99/1234`.
      const partial = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
        response.headers.get('content-range') ?? '',
      );
      if (response.status === 206 && partial) {
        return {
          body,
          size: Number(partial[3]),
          range: { start: Number(partial[1]), end: Number(partial[2]) },
        };
      }
      const length = Number(response.headers.get('content-length'));
      return { body, size: Number.isFinite(length) && length > 0 ? length : null };
    },
    async delete(key) {
      const response = await send('DELETE', key);
      if (!response.ok && response.status !== 404) throw await fail(`DELETE ${key}`, response);
      await response.body?.cancel();
    },
    async url(key, expiresSeconds = 3600) {
      return presignUrl({
        url: urlOf(key),
        date: now(),
        expiresSeconds: Math.min(Math.max(1, Math.floor(expiresSeconds)), 604_800),
        scope,
        credentials: options.credentials,
      });
    },
  };
}
