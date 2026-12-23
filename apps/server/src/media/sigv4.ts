import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for S3-compatible storage (AWS S3, Cloudflare R2, MinIO, Backblaze B2,
 * Wasabi…), with `fetch` only and no SDK. The signer signs exactly the headers it is given: the
 * caller adds `x-amz-content-sha256` (S3 requires it). Tested against AWS's published examples
 * (media/__tests__/sigv4.test.ts).
 *
 * Paths are encoded once, as S3 expects (other AWS services encode twice; not needed here).
 */

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary credentials only. */
  sessionToken?: string;
}

export interface SigV4Scope {
  region: string;
  service: string;
}

/** The hash of an empty payload, and the marker for a payload that is not signed. */
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const ALGORITHM = 'AWS4-HMAC-SHA256';

export const sha256Hex = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

/** `20130524T000000Z`. */
export const amzDate = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** RFC 3986 encoding: everything but unreserved characters, `/` kept when `keepSlash`. */
export function uriEncode(value: string, keepSlash = false): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === '/')) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function canonicalHeaders(headers: Record<string, string>) {
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase().trim(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    canonical: entries.map(([k, v]) => `${k}:${v}\n`).join(''),
    signed: entries.map(([k]) => k).join(';'),
  };
}

export interface CanonicalInput {
  method: string;
  /** The decoded path, e.g. `/bucket/brand/ab12….jpg`. */
  path: string;
  query?: URLSearchParams;
  headers: Record<string, string>;
  payloadHash: string;
}

export function canonicalRequest(input: CanonicalInput): {
  request: string;
  signedHeaders: string;
} {
  const { canonical, signed } = canonicalHeaders(input.headers);
  const request = [
    input.method.toUpperCase(),
    uriEncode(input.path || '/', true),
    canonicalQuery(input.query ?? new URLSearchParams()),
    canonical,
    signed,
    input.payloadHash,
  ].join('\n');
  return { request, signedHeaders: signed };
}

const credentialScope = (date: Date, scope: SigV4Scope) =>
  `${amzDate(date).slice(0, 8)}/${scope.region}/${scope.service}/aws4_request`;

export function stringToSign(canonical: string, date: Date, scope: SigV4Scope): string {
  return [ALGORITHM, amzDate(date), credentialScope(date, scope), sha256Hex(canonical)].join('\n');
}

export function signature(
  toSign: string,
  date: Date,
  scope: SigV4Scope,
  secretAccessKey: string,
): string {
  const kDate = hmac(`AWS4${secretAccessKey}`, amzDate(date).slice(0, 8));
  const kRegion = hmac(kDate, scope.region);
  const kService = hmac(kRegion, scope.service);
  const kSigning = hmac(kService, 'aws4_request');
  return createHmac('sha256', kSigning).update(toSign).digest('hex');
}

/**
 * The `Authorization` header for a request whose headers (including `host` and `x-amz-date`)
 * are all signed.
 */
export function authorizationHeader(
  input: CanonicalInput,
  date: Date,
  scope: SigV4Scope,
  credentials: SigV4Credentials,
): string {
  const { request, signedHeaders } = canonicalRequest(input);
  const sig = signature(
    stringToSign(request, date, scope),
    date,
    scope,
    credentials.secretAccessKey,
  );
  return (
    `${ALGORITHM} Credential=${credentials.accessKeyId}/${credentialScope(date, scope)}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${sig}`
  );
}

/**
 * Signs a request: returns the headers to send (`host` is left for fetch to set, with the same
 * value). `extraHeaders` are signed too.
 */
export function signHeaders(options: {
  method: string;
  url: URL;
  payloadHash: string;
  date: Date;
  scope: SigV4Scope;
  credentials: SigV4Credentials;
  extraHeaders?: Record<string, string>;
}): Record<string, string> {
  const { url, credentials } = options;
  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-date': amzDate(options.date),
    'x-amz-content-sha256': options.payloadHash,
    ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
    ...options.extraHeaders,
  };
  const authorization = authorizationHeader(
    {
      method: options.method,
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      headers,
      payloadHash: options.payloadHash,
    },
    options.date,
    options.scope,
    credentials,
  );
  const { host: _host, ...rest } = headers;
  return { ...rest, authorization };
}

/** A presigned GET URL (query-string authentication), valid for `expiresSeconds`. */
export function presignUrl(options: {
  method?: string;
  url: URL;
  date: Date;
  expiresSeconds: number;
  scope: SigV4Scope;
  credentials: SigV4Credentials;
}): string {
  const { url, date, scope, credentials } = options;
  const method = options.method ?? 'GET';
  const signed = new URL(url.toString());
  const params = signed.searchParams;
  params.set('X-Amz-Algorithm', ALGORITHM);
  params.set('X-Amz-Credential', `${credentials.accessKeyId}/${credentialScope(date, scope)}`);
  params.set('X-Amz-Date', amzDate(date));
  params.set('X-Amz-Expires', String(options.expiresSeconds));
  if (credentials.sessionToken) params.set('X-Amz-Security-Token', credentials.sessionToken);
  params.set('X-Amz-SignedHeaders', 'host');
  const { request } = canonicalRequest({
    method,
    path: decodeURIComponent(signed.pathname),
    query: params,
    headers: { host: signed.host },
    payloadHash: UNSIGNED_PAYLOAD,
  });
  const sig = signature(
    stringToSign(request, date, scope),
    date,
    scope,
    credentials.secretAccessKey,
  );
  const query = `${canonicalQuery(params)}&X-Amz-Signature=${sig}`;
  return `${signed.origin}${uriEncode(decodeURIComponent(signed.pathname), true)}?${query}`;
}
