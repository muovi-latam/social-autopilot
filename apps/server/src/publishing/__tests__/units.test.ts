import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config.js';
import type { CredentialRow } from '../../store/index.js';
import { catalogAudioState, isLocalRedirect, platformHealth } from '../connections.js';
import { audioConfiguration, toCatalogSong } from '../meta/audio.js';
import { publishToMeta } from '../meta/publish.js';
import { GraphError, classify, createGraphClient } from '../meta/graph.js';
import { backoffMs } from '../publisher.js';
import { REDACTED, redactSecrets, redactValues } from '../redact.js';
import { signedMediaUrl, verifySignedMedia } from '../signedMedia.js';
import { publishingSetupFromConfig } from '../setup.js';
import {
  TokenDecryptError,
  createTokenCipher,
  credentialContext,
  keyIdOf,
} from '../tokenCrypto.js';
import { APP_ID, APP_SECRET, PAGE_TOKEN, graphError } from './fakeMeta.js';

const key = () => randomBytes(32).toString('base64');
const CONTEXT = credentialContext('00000000-0000-4000-8000-0000000000aa', 'meta');

describe('token encryption (AES-256-GCM)', () => {
  it('round-trips and never stores the plaintext', () => {
    const cipher = createTokenCipher(key());
    const sealed = cipher.seal(PAGE_TOKEN, CONTEXT);
    expect(sealed.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(sealed.ciphertext).not.toContain(PAGE_TOKEN);
    expect(Buffer.from(sealed.ciphertext, 'base64').toString('latin1')).not.toContain('EAAFake');
    expect(cipher.open(sealed, CONTEXT)).toBe(PAGE_TOKEN);
    // A fresh IV each time: the same token never gives the same ciphertext.
    expect(cipher.seal(PAGE_TOKEN, CONTEXT).ciphertext).not.toBe(sealed.ciphertext);
  });

  it('detects tampering with the ciphertext, the tag, the IV or the context', () => {
    const cipher = createTokenCipher(key());
    const sealed = cipher.seal(PAGE_TOKEN, CONTEXT);
    const raw = Buffer.from(sealed.ciphertext, 'base64');
    for (const position of [0, 13, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[position] = (bad[position] ?? 0) ^ 0x01;
      expect(() => cipher.open({ ...sealed, ciphertext: bad.toString('base64') }, CONTEXT)).toThrow(
        TokenDecryptError,
      );
    }
    // Moved to another brand's row: refused.
    expect(() =>
      cipher.open(sealed, credentialContext('00000000-0000-4000-8000-0000000000bb', 'meta')),
    ).toThrow(TokenDecryptError);
    expect(() => cipher.open({ ...sealed, ciphertext: 'AAAA' }, CONTEXT)).toThrow(/too short/);
    try {
      cipher.open(
        { ...sealed, ciphertext: raw.subarray(0, raw.length - 1).toString('base64') },
        CONTEXT,
      );
    } catch (error) {
      expect(String(error)).not.toContain(PAGE_TOKEN);
      expect(String(error)).not.toContain(sealed.ciphertext);
    }
  });

  it('rotates: old keys still read, new ciphertexts use the current key', () => {
    const oldKey = key();
    const newKey = key();
    const before = createTokenCipher(oldKey).seal(PAGE_TOKEN, CONTEXT);
    const withoutOld = createTokenCipher(newKey);
    expect(() => withoutOld.open(before, CONTEXT)).toThrow(/TOKEN_ENCRYPTION_OLD_KEYS/);
    const rotating = createTokenCipher(newKey, [oldKey]);
    expect(rotating.isStale(before.keyId)).toBe(true);
    const after = rotating.seal(rotating.open(before, CONTEXT), CONTEXT);
    expect(after.keyId).toBe(keyIdOf(Buffer.from(newKey, 'base64')));
    expect(rotating.isStale(after.keyId)).toBe(false);
    expect(withoutOld.open(after, CONTEXT)).toBe(PAGE_TOKEN);
  });

  it('the config refuses a key that is not 32 bytes, without echoing it', () => {
    const short = Buffer.from('too short a key').toString('base64');
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', TOKEN_ENCRYPTION_KEY: short })).toThrow(
      /TOKEN_ENCRYPTION_KEY: must be 32 random bytes/,
    );
    try {
      loadConfig({ DATABASE_URL: 'postgres://x', TOKEN_ENCRYPTION_KEY: short });
    } catch (error) {
      expect(String(error)).not.toContain(short);
    }
  });
});

describe('publishing switches and setup', () => {
  it('publishing is off by default and the API mode needs its settings', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://x' });
    expect(config.PUBLISHING_ENABLED).toBe(false);
    expect(config.META_GRAPH_VERSION).toBe('v27.0');
    const setup = publishingSetupFromConfig(config);
    expect(setup.cipher).toBeNull();
    expect(setup.missing).toEqual([
      'TOKEN_ENCRYPTION_KEY',
      'META_APP_ID',
      'META_APP_SECRET',
      'META_REDIRECT_URI',
      'PUBLIC_BASE_URL',
      'MEDIA_URL_SECRET',
    ]);
    const on = loadConfig({
      DATABASE_URL: 'postgres://x',
      PUBLISHING_ENABLED: 'true',
      PUBLISHING_DISABLED_PLATFORMS: 'instagram, facebook',
    });
    expect(on.PUBLISHING_ENABLED).toBe(true);
    expect(on.PUBLISHING_DISABLED_PLATFORMS).toEqual(['instagram', 'facebook']);
    expect(() =>
      loadConfig({ DATABASE_URL: 'postgres://x', PUBLISHING_DISABLED_PLATFORMS: 'myspace' }),
    ).toThrow(/PUBLISHING_DISABLED_PLATFORMS/);
  });

  it('reads the empty values docker-compose passes for unset settings as unset', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://x',
      PUBLISHING_ENABLED: 'false',
      PUBLISHING_DISABLED_PLATFORMS: '',
      META_APP_ID: '',
      META_REDIRECT_URI: '',
      PUBLIC_BASE_URL: '',
      META_GRAPH_VERSION: 'v27.0',
      PUBLISH_MAX_ATTEMPTS: '5',
      TOKEN_HEALTH_CRON: '0 7 * * *',
    });
    expect(config.PUBLISHING_DISABLED_PLATFORMS).toEqual([]);
    expect(config.META_APP_ID).toBeUndefined();
    expect(config.PUBLIC_BASE_URL).toBeUndefined();
  });

  it('backs off four times longer each attempt, at most 6 hours', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 60) / 1000)).toEqual([60, 240, 960, 3840]);
    expect(backoffMs(12, 60)).toBe(6 * 3_600_000);
  });
});

describe('redaction', () => {
  it('removes tokens by shape, by parameter and by header', () => {
    const line =
      `GET /v27.0/debug_token?input_token=${PAGE_TOKEN}&access_token=${APP_ID}|${APP_SECRET} ` +
      `code=abc123def&state=xyz789 {"access_token":"${PAGE_TOKEN}","token":"secret-value"} ` +
      `Authorization: Bearer abcdefghijklmnop cookie: sa_meta_oauth=binding123 ${PAGE_TOKEN}`;
    const out = redactSecrets(line);
    expect(out).not.toContain(PAGE_TOKEN);
    expect(out).not.toContain(APP_SECRET);
    expect(out).not.toContain('abc123def');
    expect(out).not.toContain('xyz789');
    expect(out).not.toContain('secret-value');
    expect(out).not.toContain('abcdefghijklmnop');
    expect(out).not.toContain('binding123');
    expect(out).toContain(REDACTED);
    // A word that merely ends in "code" is left alone.
    expect(redactSecrets('status_code=FINISHED')).toBe('status_code=FINISHED');
    expect(redactValues('the value plain-secret-123 leaked', ['plain-secret-123'])).toBe(
      `the value ${REDACTED} leaked`,
    );
  });
});

describe('signed media URLs', () => {
  const config = {
    baseUrl: 'https://social.example.com/api/',
    secret: 's'.repeat(40),
    ttlSeconds: 600,
  };
  const fileId = '11111111-1111-4111-8111-111111111111';
  const postId = '22222222-2222-4222-8222-222222222222';
  const now = new Date('2026-01-10T12:00:00Z');
  const parts = (url: string) => {
    const u = new URL(url);
    const [id = '', ext = ''] = (u.pathname.split('/').at(-1) ?? '').split('.');
    return {
      fileId: id,
      ext,
      postId: u.searchParams.get('post') ?? '',
      exp: u.searchParams.get('exp') ?? '',
      sig: u.searchParams.get('sig') ?? '',
    };
  };

  it('works for its file, format and post until it expires', () => {
    const url = signedMediaUrl(config, { fileId, ext: 'jpg', postId, now });
    expect(url).toMatch(
      /^https:\/\/social\.example\.com\/api\/public\/renders\/1{8}-.*\.jpg\?post=/,
    );
    const p = parts(url);
    expect(verifySignedMedia(config, { ...p, now })).toEqual({ ok: true });
    expect(verifySignedMedia(config, { ...p, now: new Date(now.getTime() + 599_000) })).toEqual({
      ok: true,
    });
    expect(verifySignedMedia(config, { ...p, now: new Date(now.getTime() + 601_000) })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('cannot be moved to another post, file or format, nor extended', () => {
    const p = parts(signedMediaUrl(config, { fileId, ext: 'png', postId, now }));
    const other = '33333333-3333-4333-8333-333333333333';
    expect(verifySignedMedia(config, { ...p, postId: other, now }).ok).toBe(false);
    expect(verifySignedMedia(config, { ...p, fileId: other, now }).ok).toBe(false);
    expect(verifySignedMedia(config, { ...p, ext: 'mp4', now }).ok).toBe(false);
    expect(verifySignedMedia(config, { ...p, exp: String(Number(p.exp) + 3600), now })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifySignedMedia({ ...config, secret: 't'.repeat(40) }, { ...p, now }).ok).toBe(false);
    expect(verifySignedMedia(config, { ...p, sig: 'x', now })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    // Signed with a longer TTL than this server allows: refused.
    const long = parts(
      signedMediaUrl({ ...config, ttlSeconds: 86_400 }, { fileId, ext: 'png', postId, now }),
    );
    expect(verifySignedMedia(config, { ...long, now })).toEqual({ ok: false, reason: 'too_long' });
  });
});

describe('Graph API errors', () => {
  it('classifies the documented codes', () => {
    expect([1, 2, 4, 17, 32, 341, 613, 80001, 80002].map((c) => classify(c, 400))).toEqual(
      Array(9).fill('transient'),
    );
    expect(classify(190, 400)).toBe('token');
    expect(classify(102, 400)).toBe('token');
    expect(classify(10, 403)).toBe('permission');
    expect(classify(200, 403)).toBe('permission');
    expect(classify(368, 400)).toBe('policy');
    expect(classify(506, 400)).toBe('permanent');
    expect(classify(100, 400)).toBe('permanent');
    expect(classify(null, 503)).toBe('transient');
    expect(classify(null, 429)).toBe('transient');
  });

  it('never carries the token of the call in its message', async () => {
    const graph = createGraphClient({
      version: 'v27.0',
      fetch: (async () =>
        new Response(
          JSON.stringify(
            graphError(190, `Invalid OAuth access token - Cannot parse access token ${PAGE_TOKEN}`)
              .body,
          ),
          { status: 400 },
        )) as typeof fetch,
    });
    const error = await graph
      .post('me/feed', { message: 'hi' }, PAGE_TOKEN)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GraphError);
    expect((error as GraphError).kind).toBe('token');
    expect(String((error as Error).message)).not.toContain(PAGE_TOKEN);
    const network = createGraphClient({
      version: 'v27.0',
      fetch: (async () => {
        throw new TypeError(
          `fetch failed for https://graph.facebook.com/x?access_token=${PAGE_TOKEN}`,
        );
      }) as typeof fetch,
    });
    const failed = (await network.get('x', {}, PAGE_TOKEN).catch((e: unknown) => e)) as GraphError;
    expect(failed.kind).toBe('transient');
    expect(failed.message).not.toContain(PAGE_TOKEN);
  });
});

describe('connection health', () => {
  const now = new Date('2026-03-01T12:00:00Z');
  const credential = (overrides: Partial<CredentialRow> = {}): CredentialRow => ({
    id: '00000000-0000-4000-8000-0000000000cc',
    brandId: '00000000-0000-4000-8000-0000000000aa',
    provider: 'meta',
    method: 'oauth',
    keyId: '0123456789abcdef',
    ciphertext: 'x',
    account: { pageId: '1', pageName: 'Test Page', igUserId: '2', igUsername: 'test' },
    scopes: [
      'pages_manage_posts',
      'pages_read_engagement',
      'instagram_basic',
      'instagram_content_publish',
    ],
    status: 'valid',
    expiresAt: null,
    dataAccessExpiresAt: null,
    lastCheckedAt: now,
    lastSuccessAt: now,
    lastError: null,
    connectedBy: 'ana@example.com',
    connectedAt: now,
    userTokenCiphertext: null,
    userTokenExpiresAt: null,
    ...overrides,
  });
  const days = (n: number) => new Date(now.getTime() + n * 86_400_000);

  it('is healthy with no expiry, and warns at 14 and 3 days', () => {
    expect(platformHealth('instagram', credential(), now)).toMatchObject({
      health: 'healthy',
      warnings: [],
    });
    expect(platformHealth('instagram', credential({ expiresAt: days(30) }), now).health).toBe(
      'healthy',
    );
    const two = platformHealth('facebook', credential({ expiresAt: days(14) }), now);
    expect(two).toMatchObject({ health: 'expiring' });
    expect(two.warnings[0]).toMatch(/expires in 14 days/);
    const three = platformHealth('facebook', credential({ expiresAt: days(3) }), now);
    expect(three.warnings[0]).toMatch(/expires in 3 day\(s\).*connect again now/);
    expect(platformHealth('facebook', credential({ expiresAt: days(-1) }), now)).toMatchObject({
      health: 'unhealthy',
    });
  });

  it('is unhealthy when revoked, missing a permission or the Instagram account', () => {
    const revoked = platformHealth(
      'instagram',
      credential({ status: 'revoked', lastError: 'password changed' }),
      now,
    );
    expect(revoked.health).toBe('unhealthy');
    expect(revoked.warnings[0]).toMatch(/revoked: password changed/);
    const noPublish = platformHealth('instagram', credential({ scopes: ['instagram_basic'] }), now);
    expect(noPublish.missingScopes).toEqual(['instagram_content_publish', 'pages_read_engagement']);
    expect(noPublish.health).toBe('unhealthy');
    // Facebook does not need the Instagram permissions.
    expect(
      platformHealth(
        'facebook',
        credential({ scopes: ['pages_manage_posts', 'pages_read_engagement'] }),
        now,
      ).health,
    ).toBe('healthy');
    const noIg = platformHealth(
      'instagram',
      credential({
        account: { pageId: '1', pageName: 'Test Page', igUserId: null, igUsername: null },
      }),
      now,
    );
    expect(noIg.warnings.join()).toMatch(/no linked Instagram/);
    expect(platformHealth('x', credential(), now).health).toBe('not_connected');
    expect(platformHealth('instagram', null, now).health).toBe('not_connected');
  });

  it('catalog songs need the login’s user token, an Instagram account, and warn before it expires', () => {
    expect(catalogAudioState(credential({ method: 'pasted_token' }), now)).toMatchObject({
      available: false,
      reason: expect.stringMatching(/need Facebook Login/),
    });
    expect(catalogAudioState(credential(), now).reason).toMatch(/Connect again with Facebook/);
    const withUser = (expiry: Date | null, igUserId: string | null = '2') =>
      catalogAudioState(
        credential({
          userTokenCiphertext: 'sealed',
          userTokenExpiresAt: expiry,
          account: { pageId: '1', pageName: 'Test Page', igUserId, igUsername: null },
        }),
        now,
      );
    expect(withUser(days(50))).toEqual({
      available: true,
      expiresAt: days(50).toISOString(),
      reason: null,
    });
    expect(withUser(days(10)).reason).toMatch(/work until .*connect again before then/);
    expect(withUser(days(-1))).toMatchObject({
      available: false,
      reason: expect.stringMatching(/expired/),
    });
    expect(withUser(days(50), null).available).toBe(false);
  });
});

describe('own Meta app units', () => {
  it('a local redirect is plain http on localhost, the only http address Meta allows', () => {
    expect(isLocalRedirect('http://localhost:4318/api/connections/meta/callback')).toBe(true);
    expect(isLocalRedirect('https://social.example.com/api/connections/meta/callback')).toBe(false);
    expect(isLocalRedirect('not a url')).toBe(false);
    expect(isLocalRedirect(null)).toBe(false);
  });

  it('keeps four plain fields of a song from the Audio API, and refuses odd ids', () => {
    expect(
      toCatalogSong({
        audio_id: '587784541076604',
        title: '  Morning Pipes ',
        display_artist: 'The Test Band',
        duration_in_ms: 153760.4,
      }),
    ).toEqual({
      audioId: '587784541076604',
      title: 'Morning Pipes',
      artist: 'The Test Band',
      durationMs: 153760,
    });
    expect(toCatalogSong({ audio_id: 587784541076604, title: 7 })).toEqual({
      audioId: '587784541076604',
      title: '587784541076604',
      artist: null,
      durationMs: null,
    });
    expect(toCatalogSong({ audio_id: '../me/accounts' })).toBeNull();
    expect(toCatalogSong({})).toBeNull();
    // The documented shape: {"audio_id": "…"}; the volumes are left at Meta's default.
    expect(JSON.parse(audioConfiguration('587784541076604'))).toEqual({
      audio_id: '587784541076604',
    });
  });

  it('refuses a song on anything but a single-video Reel, before any call', async () => {
    const calls: string[] = [];
    const graph = createGraphClient({
      version: 'v27.0',
      fetch: (async (url: string) => {
        calls.push(String(url));
        return new Response('{}');
      }) as unknown as typeof fetch,
    });
    const error = await publishToMeta(graph, {
      platform: 'instagram',
      format: 'image',
      caption: 'hi',
      title: null,
      altTexts: [],
      files: [{ fileId: 'f1', kind: 'image' }],
      account: { pageId: '1', pageName: 'P', igUserId: '2', igUsername: null },
      token: PAGE_TOKEN,
      audio: { audioId: '587784541076604' },
      mediaUrl: () => 'https://example.com/x.jpg',
      progress: {},
      saveProgress: async () => undefined,
      sleep: async () => undefined,
      now: () => new Date(),
    }).catch((e: unknown) => e);
    expect(String(error)).toMatch(/only on a Reel/);
    expect(calls).toHaveLength(0);
  });
});
