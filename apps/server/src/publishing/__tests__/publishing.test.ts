import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { Platform, PostContent, PostFormat } from '@social-autopilot/core';
import { describeWithDb, markRendered, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need } from '../../__tests__/helpers/llm.js';
import type { AppDeps } from '../../app.js';
import { buildApp } from '../../app.js';
import { checkDraft } from '../../drafts/checks.js';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import { checkQuality } from '../../drafts/quality.js';
import { createLocalMediaStore } from '../../media/localStore.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import {
  addVersion,
  approveVersion,
  createPost,
  getPost,
  insertSignal,
  listCalendar,
  markPublished,
  retryPublication,
  schedulePost,
} from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import type { PublishingSetup } from '../connections.js';
import { createConnections } from '../connections.js';
import { createGraphClient } from '../meta/graph.js';
import { createPublisher } from '../publisher.js';
import { redactingLog } from '../redact.js';
import { rotateTokens } from '../rotate.js';
import type { PublishingRoutesDeps } from '../routes.js';
import { OAUTH_COOKIE } from '../routes.js';
import { createSignedMediaOpener } from '../setup.js';
import { signedMediaUrl } from '../signedMedia.js';
import { createTokenCipher } from '../tokenCrypto.js';
import type { FakeMeta } from './fakeMeta.js';
import {
  APP_ID,
  APP_SECRET,
  BAD_TOKEN,
  GOOD_CODE,
  IG_ID,
  PAGE_ID,
  PAGE_TOKEN,
  PASTED_TOKEN,
  SHORT_TOKEN,
  USER_TOKEN,
  createFakeMeta,
  graphError,
} from './fakeMeta.js';

const getDb = useTestDatabase();
const NOW = new Date('2026-01-12T15:00:00Z');
const PAST = '2026-01-12T14:00:00.000Z';
const TEXT = 'Pipes by outside walls freeze first. Wrap them before the cold snap.';
const BY = 'ana@example.com';
const MEDIA = {
  baseUrl: 'https://social.example.com/api/',
  secret: 'm'.repeat(40),
  ttlSeconds: 900,
};
const roots: string[] = [];
const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
};

afterAll(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

const ALL_TOKENS = [PAGE_TOKEN, PASTED_TOKEN, SHORT_TOKEN, USER_TOKEN, APP_SECRET, GOOD_CODE];
const expectNoSecret = (text: string) => {
  for (const secret of ALL_TOKENS) expect(text).not.toContain(secret);
};

async function setup(
  options: { enabled?: boolean; disabled?: Platform[]; maxAttempts?: number } = {},
) {
  const db = getDb();
  const b = await brand(db);
  const meta: FakeMeta = createFakeMeta();
  const logs: string[] = [];
  const log = redactingLog((m: string) => logs.push(m));
  const key = randomBytes(32).toString('base64');
  const cipher = createTokenCipher(key);
  const setupInfo: PublishingSetup = {
    cipher,
    meta: {
      appId: APP_ID,
      appSecret: APP_SECRET,
      redirectUri: 'https://social.example.com/api/connections/meta/callback',
    },
    publicMedia: true,
    missing: [],
  };
  const graph = createGraphClient({ version: 'v27.0', fetch: meta.fetch });
  let now = NOW;
  const clock = () => now;
  const connections = createConnections({
    db,
    brandId: b.id,
    setup: setupInfo,
    graph,
    publishingEnabled: options.enabled ?? true,
    disabledPlatforms: options.disabled ?? [],
    log,
    now: clock,
  });
  const publisher = createPublisher({
    db,
    brandId: b.id,
    enabled: options.enabled ?? true,
    disabledPlatforms: options.disabled ?? [],
    setupMissing: [],
    maxAttempts: options.maxAttempts ?? 3,
    retryBaseSeconds: 60,
    connections,
    graph,
    media: MEDIA,
    log,
    now: clock,
    sleep: async () => undefined,
  });
  const root = await mkdtemp(join(tmpdir(), 'sa-publish-'));
  roots.push(root);
  const store = createLocalMediaStore(root);
  const openSigned = createSignedMediaOpener({ db, store, media: MEDIA, log });
  const kit = await loadExampleKit();
  const limits = await loadPlatformLimits();
  const { signal } = await insertSignal(db, {
    brandId: b.id,
    source: 'manual',
    summary: 'Cold snap expected next week',
    observedAt: '2026-01-07T10:00:00Z',
  });

  /** An approved post, scheduled in the past, with rendered files for media formats. */
  const post = async (
    platform: Platform,
    format: PostFormat,
    files: ('image' | 'video')[] = [],
    templated = false,
  ) => {
    const content: PostContent = {
      text: TEXT,
      media: [],
      hashtags: [],
      ...(templated
        ? {
            mediaPlan: {
              templateId: 'single-headline',
              slots: [
                { slot: 'image', source: 'none' as const, query: null, prompt: null, alt: null },
              ],
            },
          }
        : {}),
    };
    const topic = await approvedTopic(db, b.id);
    const created = await createPost(db, {
      topicId: topic.id,
      platform,
      format,
      content,
      templateId: content.mediaPlan?.templateId ?? null,
      createdBy: 'drafter',
      checks: checkDraft({ platform, format, content, kit, limits, signals: [signal] }),
      quality: checkQuality({ platform, format, content, kit, limits, audience: null }),
    });
    const version = need(created.versions.at(-1));
    if (files.length > 0) await renderFiles(version.id, files);
    await approveVersion(db, { postVersionId: version.id, approver: BY, acknowledgements: [] });
    await schedulePost(db, { postId: created.id, scheduledAt: PAST });
    return must(await getPost(db, created.id));
  };

  const renderFiles = async (versionId: string, files: ('image' | 'video')[]) => {
    await markRendered(db, versionId);
    const set = await db
      .selectFrom('render_sets')
      .select(['id'])
      .where('post_version_id', '=', versionId)
      .executeTakeFirstOrThrow();
    const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#0a7' } })
      .png()
      .toBuffer();
    for (const [index, kind] of files.entries()) {
      const storageKey = `renders/${versionId}/${index}.${kind === 'image' ? 'png' : 'mp4'}`;
      const body = kind === 'image' ? png : Buffer.from('fake mp4 bytes');
      await store.put(storageKey, body, kind === 'image' ? 'image/png' : 'video/mp4');
      await db
        .insertInto('renders')
        .values({
          render_set_id: set.id,
          post_version_id: versionId,
          kind,
          index,
          storage_key: storageKey,
          mime: kind === 'image' ? 'image/png' : 'video/mp4',
          width: 1080,
          height: 1350,
          duration_seconds: kind === 'video' ? 20 : null,
          size_bytes: body.length,
          report: JSON.stringify({}),
        })
        .execute();
    }
  };

  /** Connects Meta with a pasted token and turns both platforms to API mode. */
  const connect = async () => {
    await connections.pasteToken(PASTED_TOKEN, BY);
    await connections.setMode('instagram', 'api', BY);
    await connections.setMode('facebook', 'api', BY);
  };

  return {
    db,
    brandId: b.id,
    meta,
    logs,
    cipher,
    key,
    connections,
    publisher,
    openSigned,
    post,
    renderFiles,
    connect,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function app(s: Setup, logStream?: { write(line: string): void }) {
  const unused = () => Promise.reject(new Error('not used in this test'));
  const publishing: PublishingRoutesDeps = {
    connections: s.connections,
    secureCookie: true,
    webPath: '/',
    listPublications: async (id) => (await getPost(s.db, id))?.publications ?? null,
    retry: async (id, by) => {
      await retryPublication(s.db, { postId: id, by, now: NOW });
    },
    openSigned: s.openSigned,
  };
  const deps = {
    ping: async () => undefined,
    listPosts: unused,
    getBudget: unused,
    nextWeekStart: () => '2026-01-12',
    listTopics: unused,
    decideTopic: unused,
    updateTopic: unused,
    runPlan: unused,
    listPlanRuns: unused,
    createNote: unused,
    listNotes: unused,
    runSources: unused,
    listDrafts: unused,
    getPost: unused,
    draftTopic: unused,
    redraftPost: unused,
    publishing,
  } as AppDeps;
  return buildApp(deps, logStream ? { logStream } : {});
}

const cookieOf = (header: string | string[] | undefined) =>
  String(Array.isArray(header) ? header[0] : header)
    .split(';')[0]
    ?.split('=')[1] ?? '';

describeWithDb('connections', () => {
  it('runs Facebook Login with state, PKCE and a browser binding, and stores only ciphertext', async () => {
    const s = await setup();
    const lines: string[] = [];
    const server = app(s, { write: (line) => lines.push(line) });
    const start = await server.inject({
      method: 'POST',
      url: '/connections/meta/oauth/start',
      payload: { by: BY },
    });
    expect(start.statusCode).toBe(200);
    const cookie = start.headers['set-cookie'];
    expect(String(cookie)).toMatch(/HttpOnly; SameSite=Lax; Max-Age=900; Secure/);
    const url = new URL(start.json<{ url: string }>().url);
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v27.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe(APP_ID);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('scope')).toContain('instagram_content_publish');
    const state = need(url.searchParams.get('state') ?? undefined);
    const binding = cookieOf(cookie);

    // A state nobody started, or the right state from another browser: refused.
    const forged = await server.inject({
      method: 'GET',
      url: `/connections/meta/callback?code=${GOOD_CODE}&state=forged-state-value`,
      headers: { cookie: `${OAUTH_COOKIE}=${binding}` },
    });
    expect(forged.statusCode).toBe(303);
    expect(forged.headers.location).toMatch(/oauthError=.*does\+not\+match/);
    const otherBrowser = await server.inject({
      method: 'GET',
      url: `/connections/meta/callback?code=${GOOD_CODE}&state=${state}`,
      headers: { cookie: `${OAUTH_COOKIE}=another-browser` },
    });
    expect(otherBrowser.headers.location).toMatch(/oauthError=.*another\+browser/);
    // That attempt used up nothing yet: the session is still waiting for its own browser.
    expect(s.meta.callsTo('GET oauth/access_token')).toHaveLength(0);

    const back = await server.inject({
      method: 'GET',
      url: `/connections/meta/callback?code=${GOOD_CODE}&state=${state}`,
      headers: { cookie: `${OAUTH_COOKIE}=${binding}` },
    });
    expect(back.statusCode).toBe(303);
    const sessionId = need(/oauth=([0-9a-f-]{36})/.exec(String(back.headers.location))?.[1]);
    const [exchange] = s.meta.callsTo('GET oauth/access_token');
    expect(exchange?.params.code_verifier).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(exchange?.params.redirect_uri).toBe(
      'https://social.example.com/api/connections/meta/callback',
    );
    // The same state cannot be used twice.
    const replay = await server.inject({
      method: 'GET',
      url: `/connections/meta/callback?code=${GOOD_CODE}&state=${state}`,
      headers: { cookie: `${OAUTH_COOKIE}=${binding}` },
    });
    expect(replay.headers.location).toMatch(/oauthError=.*already\+used/);
    expect(s.meta.callsTo('GET oauth/access_token')).toHaveLength(2);

    const session = await server.inject({
      method: 'GET',
      url: `/connections/meta/sessions/${sessionId}`,
      headers: { cookie: `${OAUTH_COOKIE}=${binding}` },
    });
    expect(session.json<{ pages: { pageId: string; igUserId: string | null }[] }>().pages).toEqual([
      expect.objectContaining({ pageId: PAGE_ID, igUserId: IG_ID }),
      expect.objectContaining({ pageId: '100000000000002', igUserId: null }),
    ]);
    const noCookie = await server.inject({
      method: 'GET',
      url: `/connections/meta/sessions/${sessionId}`,
    });
    expect(noCookie.statusCode).toBe(400);

    const selected = await server.inject({
      method: 'POST',
      url: `/connections/meta/sessions/${sessionId}/select`,
      headers: { cookie: `${OAUTH_COOKIE}=${binding}` },
      payload: { pageId: PAGE_ID, by: BY },
    });
    expect(selected.statusCode).toBe(200);
    const view = selected.json<{
      connections: { platform: string; health: string; credential: unknown }[];
    }>();
    expect(view.connections.find((c) => c.platform === 'instagram')).toMatchObject({
      health: 'healthy',
      credential: expect.objectContaining({
        method: 'oauth',
        account: expect.objectContaining({ igUsername: 'acme.plumbing.test' }),
      }),
    });

    // What is stored: ciphertext only, and the login session is gone.
    const rows = await s.db.selectFrom('platform_credentials').selectAll().execute();
    expect(rows).toHaveLength(1);
    expectNoSecret(JSON.stringify(rows));
    expect(
      s.cipher.open(
        { keyId: need(rows[0]).token_key_id, ciphertext: need(rows[0]).token_ciphertext },
        `credential:${s.brandId}:meta`,
      ),
    ).toBe(PAGE_TOKEN);
    expect(await s.db.selectFrom('oauth_sessions').selectAll().execute()).toHaveLength(0);

    // No response and no log line carried a token, the code, the state or the app secret.
    for (const response of [start, forged, otherBrowser, back, replay, session, selected]) {
      expectNoSecret(response.body);
      expectNoSecret(JSON.stringify(response.headers));
    }
    const logged = lines.join('\n') + s.logs.join('\n');
    expect(logged).toContain('/connections/meta/callback');
    expectNoSecret(logged);
    expect(logged).not.toContain(state);
    expect(logged).not.toContain(binding);
  });

  it('checks a pasted token with debug_token before saving it, and refuses a bad one', async () => {
    const s = await setup();
    const server = app(s);
    const bad = await server.inject({
      method: 'POST',
      url: '/connections/meta/token',
      payload: { token: BAD_TOKEN, by: BY },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: string }>().error).toMatch(/not valid/);
    expect(bad.body).not.toContain(BAD_TOKEN);
    s.meta.tokens.set(USER_TOKEN, { scopes: [], expiresAt: 0, type: 'USER' });
    const user = await server.inject({
      method: 'POST',
      url: '/connections/meta/token',
      payload: { token: USER_TOKEN, by: BY },
    });
    expect(user.json<{ error: string }>().error).toMatch(/USER token; paste a Page access token/);
    expect(await s.db.selectFrom('platform_credentials').selectAll().execute()).toHaveLength(0);

    const ok = await server.inject({
      method: 'POST',
      url: '/connections/meta/token',
      payload: { token: PASTED_TOKEN, by: BY },
    });
    expect(ok.statusCode).toBe(200);
    expectNoSecret(ok.body);
    const [debug] = s.meta.callsTo('GET debug_token');
    expect(debug?.params.access_token).toBe(`${APP_ID}|${APP_SECRET}`);
    const listing = await server.inject({ method: 'GET', url: '/connections' });
    expectNoSecret(listing.body);
    expect(listing.body).not.toContain('ciphertext');
  });

  it('allows the API mode only on platforms with an API, set up and connected', async () => {
    const s = await setup();
    await expect(s.connections.setMode('tiktok', 'api', BY)).rejects.toThrow(
      /manual only for now.*issues\/23/,
    );
    // An own app (issue #46, part C) not set up on this server.
    await expect(s.connections.setMode('linkedin', 'api', BY)).rejects.toThrow(
      /needs LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, LINKEDIN_REDIRECT_URI/,
    );
    await expect(s.connections.setMode('instagram', 'api', BY)).rejects.toThrow(
      /connect the Meta account first/,
    );
    const unconfigured = createConnections({
      db: s.db,
      brandId: s.brandId,
      setup: { cipher: null, meta: null, publicMedia: false, missing: ['TOKEN_ENCRYPTION_KEY'] },
      graph: createGraphClient({ version: 'v27.0', fetch: s.meta.fetch }),
      publishingEnabled: false,
      disabledPlatforms: [],
    });
    await expect(unconfigured.setMode('facebook', 'api', BY)).rejects.toThrow(
      /TOKEN_ENCRYPTION_KEY/,
    );
    await expect(unconfigured.pasteToken(PASTED_TOKEN, BY)).rejects.toThrow(/not set up/);
    await expect(unconfigured.startOauth(BY)).rejects.toThrow(/not set up/);
    const view = await unconfigured.view();
    expect(view).toMatchObject({
      publishingEnabled: false,
      setup: { encryptionKey: false, missing: ['TOKEN_ENCRYPTION_KEY'] },
    });
    expect(view.connections.map((c) => c.mode)).toEqual([
      'manual',
      'manual',
      'manual',
      'manual',
      'manual',
      'manual',
    ]);
    // Meta, and the own YouTube, LinkedIn and X apps (issue #46, part C); TikTok stays manual.
    expect(view.connections.filter((c) => c.apiAvailable).map((c) => c.platform)).toEqual([
      'instagram',
      'facebook',
      'x',
      'youtube',
      'linkedin',
    ]);
  });

  it('records health from debug_token: expiry warnings and revocation, without the token', async () => {
    const s = await setup();
    await s.connect();
    s.meta.tokens.set(PASTED_TOKEN, {
      scopes: [
        'pages_manage_posts',
        'pages_read_engagement',
        'instagram_basic',
        'instagram_content_publish',
      ],
      expiresAt: Math.floor(NOW.getTime() / 1000) + 10 * 86_400,
      type: 'PAGE',
      profileId: PAGE_ID,
    });
    let view = await s.connections.checkHealth();
    expect(view.connections.find((c) => c.platform === 'facebook')).toMatchObject({
      health: 'expiring',
      warnings: [expect.stringMatching(/expires in 10 days/)],
    });
    expect(s.logs.join('\n')).toMatch(/WARNING facebook: The token expires in 10 days/);
    s.meta.tokens.delete(PASTED_TOKEN);
    view = await s.connections.checkHealth();
    const ig = need(view.connections.find((c) => c.platform === 'instagram'));
    expect(ig.health).toBe('unhealthy');
    expect(ig.credential?.status).toBe('revoked');
    expect(ig.warnings[0]).toMatch(/revoked/);
    expectNoSecret(JSON.stringify(view) + s.logs.join('\n'));
  });

  it('disconnecting deletes the ciphertext and sets the platforms back to manual', async () => {
    const s = await setup();
    await s.connect();
    const view = await s.connections.disconnect(BY);
    expect(await s.db.selectFrom('platform_credentials').selectAll().execute()).toHaveLength(0);
    expect(view.connections.every((c) => c.mode === 'manual' && c.credential === null)).toBe(true);
  });

  it('rotates the encryption key, and leaves rows it cannot read', async () => {
    const s = await setup();
    await s.connect();
    const next = randomBytes(32).toString('base64');
    const rotating = createTokenCipher(next, [s.key]);
    expect(await rotateTokens(s.db, rotating)).toMatchObject({
      rotated: 1,
      current: 0,
      failed: [],
    });
    expect(await rotateTokens(s.db, rotating)).toMatchObject({ rotated: 0, current: 1 });
    const row = await s.db.selectFrom('platform_credentials').selectAll().executeTakeFirstOrThrow();
    expect(row.token_key_id).toBe(rotating.currentKeyId);
    expect(
      createTokenCipher(next).open(
        { keyId: row.token_key_id, ciphertext: row.token_ciphertext },
        `credential:${s.brandId}:meta`,
      ),
    ).toBe(PASTED_TOKEN);
    const stranger = createTokenCipher(randomBytes(32).toString('base64'));
    expect((await rotateTokens(s.db, stranger)).failed).toEqual([row.id]);
  });
});

describeWithDb('publishing', () => {
  it('publishing is off by default: nothing is picked and posts stay scheduled', async () => {
    const s = await setup({ enabled: false });
    await s.connect();
    const post = await s.post('facebook', 'text');
    expect(post.publishMode).toBe('api');
    expect(await s.publisher.sweep()).toMatchObject({
      ran: false,
      reason: 'PUBLISHING_ENABLED is off',
    });
    expect(s.meta.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(must(await getPost(s.db, post.id)).status).toBe('scheduled');
  });

  it('publishes Instagram and Facebook posts and records the id and permalink', async () => {
    const s = await setup();
    await s.connect();
    const ig = await s.post('instagram', 'image', ['image']);
    const fb = await s.post('facebook', 'text');
    const result = await s.publisher.sweep();
    expect(result).toMatchObject({ ran: true, published: 2, failed: 0 });
    const igAfter = must(await getPost(s.db, ig.id));
    expect(igAfter.status).toBe('published');
    expect(igAfter.externalId).toMatch(/^1800000/);
    expect(igAfter.publications[0]).toMatchObject({
      status: 'published',
      mode: 'api',
      attempts: 1,
      publishedBy: 'publisher',
      permalink: expect.stringMatching(/^https:\/\/www\.instagram\.com\/p\//),
    });
    const fbAfter = must(await getPost(s.db, fb.id));
    expect(fbAfter.publications[0]?.permalink).toBe(
      `https://www.facebook.com/${fbAfter.externalId}`,
    );
    // The media URL Meta was given is signed, for that post only, and serves a JPEG.
    const imageUrl = new URL(need(s.meta.mediaUrls[0]));
    const [fileId = '', ext = ''] = need(imageUrl.pathname.split('/').at(-1)).split('.');
    const query = {
      postId: imageUrl.searchParams.get('post') ?? '',
      exp: imageUrl.searchParams.get('exp') ?? '',
      sig: imageUrl.searchParams.get('sig') ?? '',
    };
    expect(query.postId).toBe(ig.id);
    const server = app(s);
    const served = await server.inject({
      method: 'GET',
      url: `/public/renders/${fileId}.${ext}?post=${query.postId}&exp=${query.exp}&sig=${query.sig}`,
    });
    // The URL was signed at NOW, in the test's past; a fresh one for the same file is served.
    expect(served.statusCode).toBe(404);
    const fresh = new URL(
      signedMediaUrl(MEDIA, { fileId, ext: 'jpg', postId: ig.id, now: new Date() }),
    );
    const ok = await server.inject({
      method: 'GET',
      url: `${fresh.pathname.replace('/api', '')}${fresh.search}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(ok.rawPayload.subarray(0, 2).toString('hex')).toBe('ffd8');
    // Signed for another post: the file is not that post's, so it is refused.
    const moved = new URL(
      signedMediaUrl(MEDIA, { fileId, ext: 'jpg', postId: fb.id, now: new Date() }),
    );
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `${moved.pathname.replace('/api', '')}${moved.search}`,
        })
      ).statusCode,
    ).toBe(404);
    const calendar = await listCalendar(s.db, {
      brandId: s.brandId,
      from: '2026-01-12',
      to: '2026-01-19',
      timeZone: 'UTC',
    });
    expect(calendar.map((e) => e.publication?.status)).toEqual(['published', 'published']);
  });

  it('leaves paused and switched-off posts scheduled, and manual posts alone', async () => {
    const s = await setup({ disabled: ['instagram'] });
    await s.connect();
    const ig = await s.post('instagram', 'image', ['image']);
    await s.connections.setPause('facebook', true, BY);
    const fb = await s.post('facebook', 'text');
    expect(await s.publisher.sweep()).toMatchObject({ published: 0, failed: 0 });
    await s.connections.setPause('facebook', false, BY);
    await s.connections.setPause(null, true, BY);
    expect(await s.publisher.sweep()).toMatchObject({ published: 0, failed: 0 });
    await s.connections.setPause(null, false, BY);
    await s.connections.setMode('facebook', 'manual', BY);
    expect(must(await getPost(s.db, fb.id)).publishMode).toBe('manual');
    expect(await s.publisher.sweep()).toMatchObject({ published: 0, failed: 0 });
    for (const id of [ig.id, fb.id]) {
      const after = must(await getPost(s.db, id));
      expect(after.status).toBe('scheduled');
      expect(after.publications).toEqual([]);
    }
    expect(s.meta.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('refuses each failed pre-check with the reason and publishes nothing', async () => {
    const s = await setup();
    await s.connect();
    // No rendered media for an image post.
    const noMedia = await s.post('facebook', 'image');
    // A blocking check recorded after approval (the render of its template has an error).
    const blocked = await s.post('facebook', 'image', ['image'], true);
    await s.db
      .updateTable('render_sets')
      .set({
        checks: JSON.stringify([
          {
            code: 'low_contrast',
            severity: 'error',
            where: 'slide 1',
            message: 'Text unreadable on the image',
          },
        ]),
      })
      .where('post_id', '=', blocked.id)
      .execute();
    await s.publisher.sweep();
    expect(must(await getPost(s.db, noMedia.id)).publications[0]?.error).toMatch(
      /no finished render/,
    );
    const blockedAfter = must(await getPost(s.db, blocked.id));
    expect(blockedAfter.status).toBe('failed');
    expect(blockedAfter.publications[0]?.error).toMatch(/not published: blocking checks stand/);

    // An unhealthy connection: the token was revoked.
    const revoked = await s.post('instagram', 'text');
    await s.db
      .updateTable('platform_credentials')
      .set({ status: 'revoked', last_error: 'password changed' })
      .execute();
    await s.publisher.sweep();
    expect(must(await getPost(s.db, revoked.id)).publications[0]?.error).toMatch(
      /not healthy.*revoked/,
    );
    expect(s.meta.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('retries transient errors with backoff, fails at once on permission errors, and can be retried', async () => {
    const s = await setup({ maxAttempts: 2 });
    await s.connect();
    const post = await s.post('facebook', 'text');
    s.meta.script(`POST ${PAGE_ID}/feed`, graphError(4, 'Application request limit reached', 400));
    expect(await s.publisher.sweep()).toMatchObject({ requeued: 1 });
    let after = must(await getPost(s.db, post.id));
    expect(after.status).toBe('scheduled');
    expect(after.publications[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      error: expect.stringMatching(/request limit/),
    });
    expect(after.publications[0]?.nextAttemptAt).toBe(
      new Date(NOW.getTime() + 60_000).toISOString(),
    );
    // Not yet due: nothing happens.
    expect(await s.publisher.sweep()).toMatchObject({ requeued: 0, published: 0 });
    s.setNow(new Date(NOW.getTime() + 61_000));
    s.meta.script(`POST ${PAGE_ID}/feed`, {
      status: 500,
      body: { error: { message: 'Unknown error', code: 1 } },
    });
    expect(await s.publisher.sweep()).toMatchObject({ failed: 1 });
    after = must(await getPost(s.db, post.id));
    expect(after.status).toBe('failed');
    expect(after.publications[0]).toMatchObject({
      status: 'failed',
      attempts: 2,
      error: expect.stringMatching(/gave up after 2 attempt/),
    });

    // Retry from the calendar: queued again, scheduled, published on the next sweep.
    await retryPublication(s.db, {
      postId: post.id,
      by: BY,
      now: new Date(NOW.getTime() + 61_000),
    });
    expect(must(await getPost(s.db, post.id)).status).toBe('scheduled');
    expect(await s.publisher.sweep()).toMatchObject({ published: 1 });
    expect(s.meta.pagePosts).toHaveLength(1);

    const denied = await s.post('facebook', 'text');
    s.meta.script(`POST ${PAGE_ID}/feed`, graphError(200, 'Permissions error', 403));
    expect(await s.publisher.sweep()).toMatchObject({ failed: 1, requeued: 0 });
    expect(must(await getPost(s.db, denied.id)).publications[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
  });

  it('a token error fails the post and marks the connection revoked', async () => {
    const s = await setup();
    await s.connect();
    const post = await s.post('facebook', 'text');
    s.meta.script(
      `POST ${PAGE_ID}/feed`,
      graphError(190, `Error validating access token ${PASTED_TOKEN}`, 400, 460),
    );
    await s.publisher.sweep();
    const after = must(await getPost(s.db, post.id));
    expect(after.status).toBe('failed');
    expectNoSecret(JSON.stringify(after) + s.logs.join('\n'));
    const view = await s.connections.view();
    expect(view.connections.find((c) => c.platform === 'facebook')?.health).toBe('unhealthy');
  });

  it('resumes after a crash mid-publish with the saved container, publishing once', async () => {
    const s = await setup();
    await s.connect();
    const post = await s.post('instagram', 'image', ['image']);
    // The worker dies after the container is made and saved (the publish call never returns).
    s.meta.script(`POST ${IG_ID}/media_publish`, new Error('worker killed'));
    await s.publisher.sweep();
    let pub = need(must(await getPost(s.db, post.id)).publications[0]);
    expect(pub.status).toBe('queued');
    const row = await s.db
      .selectFrom('publications')
      .select(['progress'])
      .executeTakeFirstOrThrow();
    const containerId = (row.progress as { instagram?: { containerId?: string } }).instagram
      ?.containerId;
    expect(containerId).toBeTruthy();
    s.setNow(new Date(NOW.getTime() + 10 * 60_000));
    await s.publisher.sweep();
    pub = need(must(await getPost(s.db, post.id)).publications[0]);
    expect(pub.status).toBe('published');
    expect(s.meta.callsTo(`POST ${IG_ID}/media`)).toHaveLength(1);
    expect(s.meta.callsTo(`POST ${IG_ID}/media_publish`).at(-1)?.params.creation_id).toBe(
      containerId,
    );
  });

  it('takes over a publication whose worker died once its lease ran out, never sooner', async () => {
    const s = await setup();
    await s.connect();
    const post = await s.post('facebook', 'text');
    const version = need(post.versions.at(-1));
    await s.db
      .insertInto('publications')
      .values({
        brand_id: s.brandId,
        post_id: post.id,
        post_version_id: version.id,
        platform: 'facebook',
        mode: 'api',
        status: 'publishing',
        attempts: 1,
        locked_until: new Date(NOW.getTime() + 5 * 60_000),
        started_at: NOW,
        progress: JSON.stringify({}),
      })
      .execute();
    expect(await s.publisher.sweep()).toMatchObject({ published: 0 });
    s.setNow(new Date(NOW.getTime() + 6 * 60_000));
    expect(await s.publisher.sweep()).toMatchObject({ published: 1 });
    expect(need(must(await getPost(s.db, post.id)).publications[0]).attempts).toBe(2);
  });
});

describeWithDb('publication rules in the database', () => {
  it('one publication per version and platform; final states stay final', async () => {
    const s = await setup();
    await s.connect();
    const post = await s.post('facebook', 'text');
    await s.publisher.sweep();
    const row = await s.db.selectFrom('publications').selectAll().executeTakeFirstOrThrow();
    await expect(
      s.db
        .insertInto('publications')
        .values({
          brand_id: s.brandId,
          post_id: post.id,
          post_version_id: row.post_version_id,
          platform: 'facebook',
          mode: 'manual',
          status: 'queued',
          progress: JSON.stringify({}),
        })
        .execute(),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      s.db
        .updateTable('publications')
        .set({ status: 'failed', error: 'x', published_at: null })
        .where('id', '=', row.id)
        .execute(),
    ).rejects.toThrow(/is already published/);
    // A published post takes no new version.
    await expect(
      addVersion(s.db, {
        postId: post.id,
        content: { text: 'changed', media: [], hashtags: [] },
        createdBy: BY,
        checks: [],
      }),
    ).rejects.toThrow();
  });

  it('a new version cancels the old version’s failed publication and resets the post', async () => {
    const s = await setup();
    await s.connect();
    const post = await s.post('facebook', 'text');
    s.meta.script(`POST ${PAGE_ID}/feed`, graphError(368, 'Blocked as spam', 400));
    await s.publisher.sweep();
    expect(must(await getPost(s.db, post.id)).status).toBe('failed');
    await addVersion(s.db, {
      postId: post.id,
      content: { text: `${TEXT} Updated.`, media: [], hashtags: [] },
      createdBy: BY,
      checks: [],
    });
    const after = must(await getPost(s.db, post.id));
    expect(after.status).toBe('draft');
    expect(after.publications[0]?.status).toBe('cancelled');
  });

  it('marks a post published by hand through the same table', async () => {
    const s = await setup();
    const post = await s.post('linkedin', 'text');
    expect(post.publishMode).toBe('manual');
    await markPublished(s.db, {
      postId: post.id,
      mode: 'manual',
      by: BY,
      externalId: null,
      permalink: 'https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000001/',
    });
    const after = must(await getPost(s.db, post.id));
    expect(after.status).toBe('published');
    expect(after.publications[0]).toMatchObject({
      mode: 'manual',
      status: 'published',
      publishedBy: BY,
    });
  });
});
