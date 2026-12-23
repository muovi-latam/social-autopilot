import { describe, expect, it } from 'vitest';
import { MediaDownloadError } from '../errors.js';
import { downloadMedia, hostAllowed, materialize } from '../media/download.js';
import { createNoImageModel, createNoVideoModel, generatesMedia } from '../media/none.js';
import { getPath, parsePath } from '../media/path.js';
import { envRefs, placeholders, render } from '../media/template.js';
import { wavDuration } from '../providers/googleMedia.js';
import { fakeBytes, need, scriptedFetch, wavBase64 } from './helpers.js';

describe('result paths', () => {
  it('reads dot and bracket paths, own properties only', () => {
    const value = { data: { images: [{ url: 'https://a.example/1.png' }] }, 'file.url': 'x' };
    expect(getPath(value, parsePath('data.images[0].url'))).toBe('https://a.example/1.png');
    expect(getPath(value, parsePath("$['file.url']"))).toBe('x');
    expect(getPath(value, parsePath('data.images[3].url'))).toBeUndefined();
    expect(getPath({}, parsePath('toString'))).toBeUndefined();
  });

  it('refuses anything that is not a plain path', () => {
    for (const bad of [
      '',
      'a..b',
      'a.',
      'a[*]',
      'a[?(@.x)]',
      '__proto__.x',
      'a.constructor',
      'a()',
    ]) {
      expect(() => parsePath(bad), bad).toThrow(/invalid result path/);
    }
  });
});

describe('templates', () => {
  it('keeps a whole-placeholder value typed and interpolates inside strings', () => {
    const out = render(
      {
        prompt: '{{prompt}}',
        seconds: '{{durationSeconds}}',
        label: 'clip of {{durationSeconds}}s',
      },
      { prompt: 'a boiler', durationSeconds: 5 },
      {},
    );
    expect(out).toEqual({ prompt: 'a boiler', seconds: 5, label: 'clip of 5s' });
  });

  it('reads { env } references from the environment, with a prefix', () => {
    const headers = { authorization: { env: 'RENDER_KEY', prefix: 'Bearer ' } };
    expect(envRefs(headers)).toEqual(['RENDER_KEY']);
    expect(render(headers, {}, { RENDER_KEY: 'k-1' })).toEqual({ authorization: 'Bearer k-1' });
    expect(() => render(headers, {}, {})).toThrow(/RENDER_KEY is not set/);
  });

  it('lists placeholders and refuses a missing value', () => {
    expect(placeholders({ a: ['{{prompt}} {{ aspectRatio }}'] })).toEqual([
      'prompt',
      'aspectRatio',
    ]);
    expect(() => render('{{resolution}}', {}, {})).toThrow(/\{\{resolution\}\} has no value/);
  });
});

describe('media downloads', () => {
  const policy = { allowedHosts: ['cdn.example-render.test', '*.media.example.test'] };

  it('matches exact hosts and subdomain wildcards only', () => {
    expect(hostAllowed('cdn.example-render.test', policy.allowedHosts)).toBe(true);
    expect(hostAllowed('v3.media.example.test', policy.allowedHosts)).toBe(true);
    expect(hostAllowed('media.example.test', policy.allowedHosts)).toBe(false);
    expect(hostAllowed('evilmedia.example.test', policy.allowedHosts)).toBe(false);
    expect(hostAllowed('cdn.example-render.test.evil.test', policy.allowedHosts)).toBe(false);
  });

  const download = (url: string, script: Parameters<typeof scriptedFetch>, maxBytes = 1000) => {
    const { fetch, requests } = scriptedFetch(...script);
    const run = downloadMedia({
      provider: 'http',
      kind: 'image',
      url,
      maxBytes,
      policy: {
        ...policy,
        authHeaders: { authorization: 'Bearer t' },
        authHosts: ['cdn.example-render.test'],
      },
      fetch,
      signal: new AbortController().signal,
    });
    return { run, requests };
  };

  it('downloads an allowed https file and sends auth only to the auth hosts', async () => {
    const { run, requests } = download('https://cdn.example-render.test/a.png', [
      { status: 302, body: null, headers: { location: 'https://v1.media.example.test/a.png' } },
      { status: 200, body: fakeBytes(10), headers: { 'content-type': 'image/png' } },
    ]);
    const file = await run;
    expect(file.mimeType).toBe('image/png');
    expect(Buffer.from(file.data, 'base64')).toHaveLength(10);
    expect(need(requests[0]).headers.authorization).toBe('Bearer t');
    expect(need(requests[1]).headers.authorization).toBeUndefined();
  });

  it('refuses http, other hosts, redirects off the list, wrong types and oversize files', async () => {
    const cases: [string, Parameters<typeof scriptedFetch>, RegExp][] = [
      ['http://cdn.example-render.test/a.png', [], /not https/],
      ['https://elsewhere.test/a.png', [], /elsewhere\.test is not one/],
      [
        'https://cdn.example-render.test/a.png',
        [{ status: 302, body: null, headers: { location: 'https://elsewhere.test/a.png' } }],
        /elsewhere\.test is not one/,
      ],
      [
        'https://cdn.example-render.test/a.png',
        [{ status: 200, body: fakeBytes(10), headers: { 'content-type': 'text/html' } }],
        /expected image\/\*, got text\/html/,
      ],
      [
        'https://cdn.example-render.test/a.png',
        [{ status: 200, body: fakeBytes(2000), headers: { 'content-type': 'image/png' } }],
        /1000-byte cap/,
      ],
    ];
    for (const [url, script, message] of cases) {
      const { run } = download(url, script);
      const error = await run.catch((e: unknown) => e);
      expect(error, url).toBeInstanceOf(MediaDownloadError);
      expect((error as Error).message).toMatch(message);
    }
  });

  it('caps inline and data: URL media too', async () => {
    const options = {
      provider: 'fal' as const,
      kind: 'image' as const,
      policy: { allowedHosts: [], maxBytes: { image: 4 } },
      fetch: scriptedFetch().fetch,
      signal: new AbortController().signal,
    };
    await expect(
      materialize(
        { url: `data:image/png;base64,${Buffer.from(fakeBytes(3)).toString('base64')}` },
        options,
      ),
    ).resolves.toMatchObject({ mimeType: 'image/png' });
    await expect(
      materialize(
        { data: Buffer.from(fakeBytes(9)).toString('base64'), mimeType: 'image/png' },
        options,
      ),
    ).rejects.toThrow(/over the 4-byte cap/);
    await expect(materialize({ data: 'AAAA', mimeType: 'video/mp4' }, options)).rejects.toThrow(
      /expected image/,
    );
  });

  it('reads a WAV duration from its header', () => {
    expect(wavDuration(Buffer.from(wavBase64(1.5), 'base64'))).toBeCloseTo(1.5, 5);
    expect(wavDuration(fakeBytes(100))).toBeUndefined();
  });
});

describe('generatesMedia', () => {
  it('is false for no model and for provider none, true for a real adapter', () => {
    expect(generatesMedia(null)).toBe(false);
    expect(generatesMedia(undefined)).toBe(false);
    expect(generatesMedia(createNoImageModel('use the photos in the media library'))).toBe(false);
    expect(generatesMedia(createNoVideoModel())).toBe(false);
    expect(generatesMedia({ provider: 'openai' })).toBe(true);
  });
});
