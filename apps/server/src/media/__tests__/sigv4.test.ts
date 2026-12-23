import { describe, expect, it } from 'vitest';
import { createS3MediaStore } from '../s3Store.js';
import {
  EMPTY_SHA256,
  authorizationHeader,
  canonicalRequest,
  presignUrl,
  sha256Hex,
  signHeaders,
} from '../sigv4.js';

/**
 * AWS's published Signature Version 4 examples: the "get-vanilla" case of the SigV4 test suite,
 * and the S3 examples of "Signature Calculations for the Authorization Header" (GET object,
 * PUT object) and "Authenticating Requests: Using Query Parameters" (presigned URL). The
 * expected signatures are AWS's.
 */
const S3_EXAMPLE = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};
const S3_SCOPE = { region: 'us-east-1', service: 's3' };
const MAY_24 = new Date('2013-05-24T00:00:00Z');

describe('SigV4 against AWS test vectors', () => {
  it('get-vanilla (SigV4 test suite)', () => {
    const input = {
      method: 'GET',
      path: '/',
      headers: { Host: 'example.amazonaws.com', 'X-Amz-Date': '20150830T123600Z' },
      payloadHash: EMPTY_SHA256,
    };
    expect(canonicalRequest(input).request).toBe(
      'GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n' +
        EMPTY_SHA256,
    );
    expect(
      authorizationHeader(
        input,
        new Date('2015-08-30T12:36:00Z'),
        { region: 'us-east-1', service: 'service' },
        { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      ),
    ).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });

  it('S3 GET object with a range', () => {
    const header = authorizationHeader(
      {
        method: 'GET',
        path: '/test.txt',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          range: 'bytes=0-9',
          'x-amz-content-sha256': EMPTY_SHA256,
          'x-amz-date': '20130524T000000Z',
        },
        payloadHash: EMPTY_SHA256,
      },
      MAY_24,
      S3_SCOPE,
      S3_EXAMPLE,
    );
    expect(header).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('S3 PUT object (a key with a character to encode)', () => {
    const payloadHash = sha256Hex('Welcome to Amazon S3.');
    expect(payloadHash).toBe('44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072');
    const header = authorizationHeader(
      {
        method: 'PUT',
        path: '/test$file.text',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          date: 'Fri, 24 May 2013 00:00:00 GMT',
          'x-amz-date': '20130524T000000Z',
          'x-amz-storage-class': 'REDUCED_REDUNDANCY',
          'x-amz-content-sha256': payloadHash,
        },
        payloadHash,
      },
      MAY_24,
      S3_SCOPE,
      S3_EXAMPLE,
    );
    expect(header).toContain(
      'SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, ' +
        'Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
  });

  it('S3 presigned GET URL', () => {
    const url = presignUrl({
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      date: MAY_24,
      expiresSeconds: 86400,
      scope: S3_SCOPE,
      credentials: S3_EXAMPLE,
    });
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('signHeaders adds the date and payload hash, and leaves host to fetch', () => {
    const headers = signHeaders({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      payloadHash: EMPTY_SHA256,
      date: MAY_24,
      scope: S3_SCOPE,
      credentials: S3_EXAMPLE,
      extraHeaders: { range: 'bytes=0-9' },
    });
    expect(headers).toEqual({
      'x-amz-date': '20130524T000000Z',
      'x-amz-content-sha256': EMPTY_SHA256,
      range: 'bytes=0-9',
      authorization: expect.stringContaining(
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
      ),
    });
  });
});

describe('S3 media store (stub fetch, no network)', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const responses: Response[] = [];
  const store = createS3MediaStore({
    endpoint: 'https://storage.example.test',
    bucket: 'acme-media',
    region: 'auto',
    pathStyle: true,
    prefix: 'social/',
    credentials: S3_EXAMPLE,
    now: () => MAY_24,
    fetch: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch');
      return next;
    },
  });

  it('puts a signed payload under the bucket and prefix', async () => {
    responses.push(new Response(null, { status: 200 }));
    await store.put('brand-1/abc.jpg', Buffer.from('hello'), 'image/jpeg');
    const call = calls.at(-1);
    expect(call?.url).toBe('https://storage.example.test/acme-media/social/brand-1/abc.jpg');
    expect(call?.init.method).toBe('PUT');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['x-amz-content-sha256']).toBe(sha256Hex('hello'));
    expect(headers['content-type']).toBe('image/jpeg');
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20130524\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it('gets a range, reports the whole size, and returns null on 404', async () => {
    responses.push(
      new Response('ell', { status: 206, headers: { 'content-range': 'bytes 1-3/5' } }),
    );
    const file = await store.get('brand-1/abc.jpg', { start: 1, end: 3 });
    expect(file?.size).toBe(5);
    expect(file?.range).toEqual({ start: 1, end: 3 });
    expect((calls.at(-1)?.init.headers as Record<string, string>).range).toBe('bytes=1-3');
    const chunks: Buffer[] = [];
    for await (const c of file?.body ?? []) chunks.push(Buffer.from(c as Uint8Array));
    expect(Buffer.concat(chunks).toString()).toBe('ell');

    responses.push(new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }));
    expect(await store.get('brand-1/missing.jpg')).toBeNull();
  });

  it('reports a failure with the S3 error code, never the response body', async () => {
    responses.push(
      new Response('<Error><Code>AccessDenied</Code><Message>secret</Message></Error>', {
        status: 403,
      }),
    );
    await expect(store.put('brand-1/x.jpg', Buffer.from('x'), 'image/jpeg')).rejects.toThrow(
      /HTTP 403 AccessDenied$/,
    );
  });

  it('refuses keys that are not plain relative paths', async () => {
    await expect(store.get('../other-bucket/x')).rejects.toThrow(/invalid media key/);
    await expect(store.put('/abs.jpg', Buffer.from('x'), 'image/jpeg')).rejects.toThrow(
      /invalid media key/,
    );
  });

  it('presigns a URL for platforms that fetch media themselves', async () => {
    const url = new URL((await store.url('brand-1/abc.jpg', 600)) ?? '');
    expect(url.pathname).toBe('/acme-media/social/brand-1/abc.jpg');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });
});
