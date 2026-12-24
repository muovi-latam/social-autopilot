import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OwnAppProvider, Platform, PostContent, PostFormat } from '@social-autopilot/core';
import { describeWithDb, markRendered, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need } from '../../__tests__/helpers/llm.js';
import type { AppDeps } from '../../app.js';
import { buildApp } from '../../app.js';
import { loadConfig } from '../../config.js';
import { localAppRedirectUri, localConfig } from '../../local.js';
import { createRuntime } from '../../runtime.js';
import { memorySecretStore } from '../../secrets/store.js';
import {
  approveVersion,
  createPost,
  getAppCredential,
  getPost,
  schedulePost,
  updateCredentialHealth,
} from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import { createAppHttp } from '../apps/http.js';
import type { AppPublishInput, OpenedFile } from '../apps/publish.js';
import { linkedInCommentary, linkedInPostBody } from '../apps/linkedin.js';
import { xParts } from '../apps/x.js';
import { youtubeTags, youtubeVideoResource } from '../apps/youtube.js';
import type { PublishingSetup } from '../connections.js';
import { createConnections } from '../connections.js';
import { createGraphClient } from '../meta/graph.js';
import { appHealth, emptyOwnApps } from '../ownApps.js';
import { createPublisher } from '../publisher.js';
import { redactingLog } from '../redact.js';
import type { PublishingRoutesDeps } from '../routes.js';
import { appOauthCookie } from '../routes.js';
import { ownAppsFromConfig, publishingSetupFromConfig } from '../setup.js';
import { createTokenCipher } from '../tokenCrypto.js';
import { createVersionSongs } from '../versionSongs.js';
import {
  APP_SECRETS,
  G_ACCESS,
  G_ACCESS_2,
  G_CHANNEL,
  G_CODE,
  G_ID,
  G_REFRESH,
  G_SECRET,
  LI_ACCESS,
  LI_CODE,
  LI_ID,
  LI_MEMBER,
  LI_SECRET,
  X_ACCESS,
  X_ACCESS_2,
  X_CODE,
  X_ID,
  X_REFRESH,
  X_SECRET,
  X_USER,
  createFakeApps,
} from './fakeApps.js';

/**
 * Posting to YouTube, LinkedIn (a personal profile) and X through the company's own apps
 * (issue #46, part C), against fake platform APIs: no network, nothing real, a fictional brand.
 * Built like the own Meta app's tests (ownMetaApp.test.ts): the client id and secret saved from
 * the Connections page into a keychain (in memory here), the login bound to the browser that
 * started it, the code exchanged on this server, a read-only test, a daily check that renews or
 * inspects the login, and the publishers' exact requests.
 */

const getDb = useTestDatabase();
const NOW = new Date('2026-01-12T15:00:00Z');
const PAST = '2026-01-12T14:00:00.000Z';
const BY = 'ana@example.com';
const PORT = 4318;
const HOST = `127.0.0.1:${PORT}`;
const WRONG = 'wrong-client-secret-000000000';
const CLIENT: Record<OwnAppProvider, { id: string; secret: string; code: string }> = {
  google: { id: G_ID, secret: G_SECRET, code: G_CODE },
  linkedin: { id: LI_ID, secret: LI_SECRET, code: LI_CODE },
  x: { id: X_ID, secret: X_SECRET, code: X_CODE },
};

const keychain = (s: { secrets: object }) => s.secrets as ReturnType<typeof memorySecretStore>;

const expectNoSecret = (text: string) => {
  for (const secret of [...APP_SECRETS, WRONG]) expect(text).not.toContain(secret);
};

async function setup(options: { keychain?: 'memory' | 'unavailable' } = {}) {
  const db = getDb();
  const b = await brand(db);
  const apps = createFakeApps();
  const logs: string[] = [];
  const log = redactingLog((m: string) => logs.push(m));
  const cipher = createTokenCipher(randomBytes(32).toString('base64'));
  const secrets =
    options.keychain === 'unavailable'
      ? { unavailable: 'the keychain is turned off (USE_KEYCHAIN=false)' }
      : memorySecretStore();
  const ownApps = emptyOwnApps();
  for (const provider of ['google', 'linkedin', 'x'] as const) {
    ownApps[provider].redirectUri = localAppRedirectUri(PORT, provider);
  }
  const setupInfo: PublishingSetup = {
    cipher,
    meta: null,
    publicMedia: false,
    missing: ['META_APP_ID', 'META_APP_SECRET', 'PUBLIC_BASE_URL'],
    redirectUri: null,
    metaAppSource: null,
    ownApps,
  };
  const http = createAppHttp({ fetch: apps.fetch });
  const graph = createGraphClient({ version: 'v27.0', fetch: apps.fetch });
  let now = NOW;
  const clock = () => now;
  const connections = createConnections({
    db,
    brandId: b.id,
    setup: setupInfo,
    graph,
    secrets,
    publishingEnabled: true,
    disabledPlatforms: [],
    http,
    log,
    now: clock,
  });
  const files = new Map<string, OpenedFile>();
  const readFile = async (id: string) => need(files.get(id));
  const makePublisher = (overrides: { enabled?: boolean; disabledPlatforms?: Platform[] } = {}) =>
    createPublisher({
      db,
      brandId: b.id,
      enabled: overrides.enabled ?? true,
      disabledPlatforms: overrides.disabledPlatforms ?? [],
      setupMissing: setupInfo.missing,
      maxAttempts: 3,
      retryBaseSeconds: 60,
      connections,
      graph,
      media: null,
      http,
      readFile,
      youtube: { privacyStatus: 'unlisted', madeForKids: false },
      linkedinVersion: '202611',
      log,
      now: clock,
      sleep: async () => undefined,
    });
  const songs = createVersionSongs({ db, brandId: b.id, connections, log });

  const post = async (
    platform: Platform,
    format: PostFormat,
    kinds: ('image' | 'video')[],
    extra: Partial<PostContent> = {},
  ) => {
    const content: PostContent = {
      text: 'Pipes by outside walls freeze first. Wrap them before the cold snap.',
      media: [],
      hashtags: ['#plumbing', '#winter'],
      ...extra,
    };
    const topic = await approvedTopic(db, b.id);
    const created = await createPost(db, {
      topicId: topic.id,
      platform,
      format,
      content,
      templateId: null,
      createdBy: 'drafter',
      checks: [],
    });
    const version = need(created.versions.at(-1));
    if (kinds.length > 0) {
      await markRendered(db, version.id);
      const set = await db
        .selectFrom('render_sets')
        .select(['id'])
        .where('post_version_id', '=', version.id)
        .executeTakeFirstOrThrow();
      for (const [index, kind] of kinds.entries()) {
        const row = await db
          .insertInto('renders')
          .values({
            render_set_id: set.id,
            post_version_id: version.id,
            kind,
            index,
            storage_key: `renders/${version.id}/${index}`,
            mime: kind === 'image' ? 'image/png' : 'video/mp4',
            width: 1080,
            height: 1920,
            duration_seconds: kind === 'video' ? 20 : null,
            size_bytes: 10,
            report: JSON.stringify({}),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        files.set(row.id, {
          bytes: Buffer.from(kind === 'image' ? 'png-bytes!' : 'mp4-bytes-of-a-video'),
          mime: kind === 'image' ? 'image/png' : 'video/mp4',
        });
      }
    }
    return { postId: created.id, versionId: version.id };
  };
  const approveAndSchedule = async (ids: { postId: string; versionId: string }) => {
    await approveVersion(db, { postVersionId: ids.versionId, approver: BY, acknowledgements: [] });
    await schedulePost(db, { postId: ids.postId, scheduledAt: PAST });
  };

  const lines: string[] = [];
  const unused = () => Promise.reject(new Error('not used in this test'));
  const publishing: PublishingRoutesDeps = {
    connections,
    songs,
    secureCookie: false,
    webPath: '/',
    listPublications: async (id) => (await getPost(db, id))?.publications ?? null,
    retry: unused,
    openSigned: async () => null,
  };
  const server = buildApp(
    {
      ping: async () => undefined,
      listPosts: unused,
      getBudget: unused,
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
    } as unknown as AppDeps,
    { logStream: { write: (line) => lines.push(line) } },
  );

  const saveApp = (provider: OwnAppProvider, secret?: string) =>
    server.inject({
      method: 'PUT',
      url: `/connections/apps/${provider}/app`,
      headers: { host: HOST },
      payload: {
        clientId: CLIENT[provider].id,
        clientSecret: secret ?? CLIENT[provider].secret,
        by: BY,
      },
    });

  /** The platform's login from this computer's address, through the routes. */
  const login = async (provider: OwnAppProvider) => {
    const start = await server.inject({
      method: 'POST',
      url: `/connections/apps/${provider}/oauth/start`,
      headers: { host: HOST },
      payload: { by: BY },
    });
    expect(start.statusCode).toBe(200);
    const cookie = String(start.headers['set-cookie']);
    const binding = cookie.split(';')[0]?.split('=')[1] ?? '';
    const url = new URL(start.json<{ url: string }>().url);
    const state = need(url.searchParams.get('state') ?? undefined);
    const challenge = url.searchParams.get('code_challenge');
    if (provider === 'google' || provider === 'x')
      apps.state.challenge[provider] = need(challenge ?? undefined);
    return { start, cookie, binding, state, url };
  };
  const callback = (provider: OwnAppProvider, query: string, binding: string | null) =>
    server.inject({
      method: 'GET',
      url: `/connections/apps/${provider}/callback?${query}`,
      headers: {
        host: HOST,
        ...(binding !== null ? { cookie: `${appOauthCookie(provider)}=${binding}` } : {}),
      },
    });
  const connect = async (provider: OwnAppProvider) => {
    const saved = await saveApp(provider);
    expect(saved.statusCode).toBe(200);
    const { binding, state } = await login(provider);
    const back = await callback(provider, `code=${CLIENT[provider].code}&state=${state}`, binding);
    expect(String(back.headers.location)).toContain('connected=');
    return back;
  };

  return {
    db,
    brandId: b.id,
    apps,
    logs,
    lines,
    secrets,
    setupInfo,
    connections,
    makePublisher,
    server,
    post,
    approveAndSchedule,
    saveApp,
    login,
    callback,
    connect,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

describeWithDb('own YouTube, LinkedIn and X apps: setup', () => {
  it('the local app sends each login back to 127.0.0.1, and reads the apps from the settings', () => {
    const { config } = localConfig({ PORT: String(PORT), DATA_DIR: '/tmp/sa-own-apps-test' });
    expect(config.GOOGLE_REDIRECT_URI).toBe(
      `http://127.0.0.1:${PORT}/api/connections/apps/google/callback`,
    );
    expect(config.X_REDIRECT_URI).toBe(`http://127.0.0.1:${PORT}/api/connections/apps/x/callback`);
    expect(config.LINKEDIN_REDIRECT_URI).toBe(
      `http://127.0.0.1:${PORT}/api/connections/apps/linkedin/callback`,
    );
    const empty = publishingSetupFromConfig(config).ownApps;
    expect(empty?.google).toMatchObject({ clientId: null, source: null });
    const env = ownAppsFromConfig({ ...config, X_CLIENT_ID: X_ID, X_CLIENT_SECRET: X_SECRET });
    expect(env.x).toMatchObject({ clientId: X_ID, source: 'environment' });
    const kept = ownAppsFromConfig(
      { ...config, X_CLIENT_ID: X_ID, X_CLIENT_SECRET: X_SECRET },
      new Set(['X_CLIENT_ID', 'X_CLIENT_SECRET']),
    );
    expect(kept.x.source).toBe('keychain');
  });

  it('checks the client id and secret with the platform, keeps them in the keychain, and never returns the secret', async () => {
    const s = await setup();
    for (const provider of ['google', 'linkedin', 'x'] as const) {
      const refused = await s.saveApp(provider, WRONG);
      expect(refused.statusCode).toBe(400);
      expect(refused.body).toMatch(/did not accept this client id and secret/);
      expect(
        await keychain(s).get(
          CLIENT[provider].id === G_ID
            ? 'GOOGLE_CLIENT_ID'
            : provider === 'linkedin'
              ? 'LINKEDIN_CLIENT_ID'
              : 'X_CLIENT_ID',
        ),
      ).toBeNull();
      expectNoSecret(refused.body);

      const ok = await s.saveApp(provider);
      expect(ok.statusCode).toBe(200);
      expect(ok.json<{ checked: string }>().checked).toMatch(
        /knows this client|accepted this client/,
      );
      expectNoSecret(ok.body);
      const view = ok.json<{ connections: { ownApps: { provider: string }[] } }>().connections;
      expect(view.ownApps.find((a) => a.provider === provider)).toMatchObject({
        clientId: CLIENT[provider].id,
        hasClientSecret: true,
        source: 'keychain',
        missing: [],
        checked: true,
      });
    }
    expect(await keychain(s).get('GOOGLE_CLIENT_SECRET')).toBe(G_SECRET);
    expect(await keychain(s).get('LINKEDIN_CLIENT_SECRET')).toBe(LI_SECRET);
    expect(await keychain(s).get('X_CLIENT_SECRET')).toBe(X_SECRET);
    // The check is a token call with a code that cannot be valid: nothing else is touched.
    expect(s.apps.calls.every((c) => /oauth2|oauth\/v2/.test(c.url))).toBe(true);
    const listing = await s.server.inject({ method: 'GET', url: '/connections' });
    expectNoSecret(listing.body);
    expectNoSecret(s.logs.join('\n'));
    expectNoSecret(s.lines.join('\n'));
  });

  it('refuses to save without a keychain, and LinkedIn without its secret', async () => {
    const s = await setup({ keychain: 'unavailable' });
    const refused = await s.saveApp('google');
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toMatch(/USE_KEYCHAIN=false.*GOOGLE_CLIENT_ID/);
    const t = await setup();
    const noSecret = await t.server.inject({
      method: 'PUT',
      url: '/connections/apps/linkedin/app',
      payload: { clientId: LI_ID, by: BY },
    });
    expect(noSecret.statusCode).toBe(400);
    expect(noSecret.body).toMatch(/needs its client secret/);
  });
});

describeWithDb('own YouTube, LinkedIn and X apps: login', () => {
  it('binds state and PKCE to the browser, exchanges the code here, and stores the tokens encrypted', async () => {
    const s = await setup();
    for (const provider of ['google', 'linkedin', 'x'] as const) {
      await s.saveApp(provider);
      const { url, cookie, binding, state } = await s.login(provider);
      expect(cookie).toMatch(new RegExp(`^${appOauthCookie(provider)}=.+; HttpOnly; SameSite=Lax`));
      expect(url.searchParams.get('redirect_uri')).toBe(localAppRedirectUri(PORT, provider));
      expect(url.searchParams.get('client_id')).toBe(CLIENT[provider].id);
      if (provider === 'linkedin') {
        // LinkedIn's standard flow has no PKCE (only its native flow, on request).
        expect(url.searchParams.get('code_challenge')).toBeNull();
        expect(url.searchParams.get('scope')).toBe('openid profile w_member_social');
      } else {
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      }
      if (provider === 'google') {
        expect(url.searchParams.get('access_type')).toBe('offline');
        expect(url.searchParams.get('scope')).toContain('youtube.upload');
      }
      if (provider === 'x') {
        expect(url.searchParams.get('scope')).toBe(
          'tweet.read tweet.write users.read offline.access media',
        );
      }

      // Another browser (no or another cookie) cannot complete it.
      const foreign = await s.callback(
        provider,
        `code=${CLIENT[provider].code}&state=${state}`,
        'x'.repeat(43),
      );
      expect(String(foreign.headers.location)).toMatch(/appError=.*another\+browser/);
      const { binding: b2, state: st2 } = await s.login(provider);
      const back = await s.callback(provider, `code=${CLIENT[provider].code}&state=${st2}`, b2);
      expect(back.statusCode).toBe(303);
      expect(String(back.headers.location)).toMatch(
        new RegExp(`^/#/connections\\?app=${provider}&connected=`),
      );
      expect(String(back.headers['set-cookie'])).toMatch(/Max-Age=0/);
      expectNoSecret(back.body + String(back.headers.location));
      // Used once.
      const again = await s.callback(provider, `code=${CLIENT[provider].code}&state=${st2}`, b2);
      expect(String(again.headers.location)).toMatch(/appError=/);
      void binding;
    }
    const google = need((await getAppCredential(s.db, s.brandId, 'google')) ?? undefined);
    expect(google.profile).toEqual({
      id: G_CHANNEL.id,
      name: G_CHANNEL.title,
      handle: G_CHANNEL.handle,
    });
    expect(google.refreshTokenCiphertext).not.toBeNull();
    expect(google.ciphertext).not.toContain(G_ACCESS);
    const exchange = s.apps
      .callsTo('oauth2.googleapis.com/token')
      .find(
        (c) =>
          (c.body as { grant_type?: string }).grant_type === 'authorization_code' &&
          (c.body as { code?: string }).code === G_CODE,
      );
    expect(exchange?.body).toMatchObject({
      client_id: G_ID,
      redirect_uri: localAppRedirectUri(PORT, 'google'),
    });
    expect((exchange?.body as { code_verifier: string }).code_verifier).toMatch(
      /^[A-Za-z0-9_-]{43,128}$/,
    );

    const linkedin = need((await getAppCredential(s.db, s.brandId, 'linkedin')) ?? undefined);
    expect(linkedin.profile).toEqual({ id: LI_MEMBER.sub, name: LI_MEMBER.name, handle: null });
    expect(linkedin.refreshTokenCiphertext).toBeNull();
    expect(linkedin.scopes).toEqual(['openid', 'profile', 'w_member_social']);
    expect(linkedin.expiresAt?.getTime()).toBeGreaterThan(NOW.getTime() + 59 * 86_400_000);

    const x = need((await getAppCredential(s.db, s.brandId, 'x')) ?? undefined);
    expect(x.profile).toEqual({ id: X_USER.id, name: X_USER.name, handle: X_USER.username });
    // A confidential client: Basic auth, not the secret in the body.
    const xExchange = s.apps.callsTo('api.x.com/2/oauth2/token').at(-1);
    expect(xExchange?.headers.authorization).toMatch(/^Basic /);
    expect(JSON.stringify(xExchange?.body)).not.toContain(X_SECRET);

    const view = await s.server.inject({ method: 'GET', url: '/connections' });
    expectNoSecret(view.body);
    expect(view.body).not.toContain('ciphertext');
    const yt = view
      .json<{ connections: { platform: string; health: string; credential: unknown }[] }>()
      .connections.find((c) => c.platform === 'youtube');
    expect(yt).toMatchObject({
      health: 'healthy',
      credential: { provider: 'google', refreshable: true, profile: { name: G_CHANNEL.title } },
    });
    expectNoSecret(s.logs.join('\n'));
    expectNoSecret(s.lines.join('\n'));
  });

  it('starts the login only from the redirect address, and refuses an expired one', async () => {
    const s = await setup();
    await s.saveApp('x');
    const other = await s.server.inject({
      method: 'POST',
      url: '/connections/apps/x/oauth/start',
      headers: { host: `localhost:${PORT}` },
      payload: { by: BY },
    });
    expect(other.statusCode).toBe(409);
    expect(other.body).toMatch(/open this page at http:\/\/127\.0\.0\.1:4318/);
    const { binding, state } = await s.login('x');
    // Sixteen minutes later: the session row was given 15.
    await s.db
      .updateTable('oauth_sessions')
      .set({ expires_at: new Date(NOW.getTime() - 60_000) })
      .execute();
    const late = await s.callback('x', `code=${X_CODE}&state=${state}`, binding);
    expect(String(late.headers.location)).toMatch(/appError=.*15\+minutes/);
  });

  it('a login without a required permission keeps the platform out of API mode', async () => {
    const s = await setup();
    s.apps.state.googleScope = 'https://www.googleapis.com/auth/youtube.readonly';
    await s.connect('google');
    const view = await s.connections.view();
    const yt = need(view.connections.find((c) => c.platform === 'youtube'));
    expect(yt.health).toBe('unhealthy');
    expect(yt.credential?.missingScopes).toEqual([
      'https://www.googleapis.com/auth/youtube.upload',
    ]);
    await expect(s.connections.setMode('youtube', 'api', BY)).rejects.toThrow(
      /not healthy.*Missing permission/,
    );
    const test = await s.connections.apps.testConnection('google');
    expect(test.ok).toBe(false);
    expect(test.checks.find((c) => c.id === 'permissions')).toMatchObject({ ok: false });
  });
});

describeWithDb('own YouTube, LinkedIn and X apps: health, refresh, test, disconnect', () => {
  it('switching to API mode needs the app set up, a connection and a healthy login', async () => {
    const s = await setup();
    await expect(s.connections.setMode('x', 'api', BY)).rejects.toThrow(/needs X_CLIENT_ID/);
    await s.saveApp('x');
    await expect(s.connections.setMode('x', 'api', BY)).rejects.toThrow(/connect x first/);
    await s.connect('x');
    const view = await s.connections.setMode('x', 'api', BY);
    expect(view.connections.find((c) => c.platform === 'x')?.mode).toBe('api');
    // Meta stays as it was: its own setup is still missing.
    await expect(s.connections.setMode('instagram', 'api', BY)).rejects.toThrow(/META_APP_ID/);
    const x = need((await getAppCredential(s.db, s.brandId, 'x')) ?? undefined);
    await updateCredentialHealth(s.db, x.id, { status: 'revoked', lastError: 'revoked by X' });
    await s.connections.setMode('x', 'manual', BY);
    await expect(s.connections.setMode('x', 'api', BY)).rejects.toThrow(/not healthy/);
  });

  it('renews the Google and X tokens before use and daily, and marks a refused renewal', async () => {
    const s = await setup();
    await s.connect('google');
    await s.connect('x');
    // Two hours later the X token and the Google token have expired: they are renewed first.
    s.setNow(new Date(NOW.getTime() + 3 * 3_600_000));
    const x = await s.connections.apps.access('x');
    expect(x).toMatchObject({ ok: true, token: X_ACCESS_2 });
    const g = await s.connections.apps.access('youtube');
    expect(g).toMatchObject({ ok: true, token: G_ACCESS_2 });
    const refresh = s.apps.callsTo('oauth2.googleapis.com/token').at(-1);
    expect(refresh?.body).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: G_REFRESH,
      client_id: G_ID,
    });
    // X rotates its refresh token: the new one is kept (a second renewal uses it).
    s.setNow(new Date(NOW.getTime() + 6 * 3_600_000));
    await s.connections.checkHealth();
    const rotated = s.apps.callsTo('api.x.com/2/oauth2/token').at(-1);
    expect(rotated?.body).toMatchObject({ grant_type: 'refresh_token' });
    expect(JSON.stringify(rotated?.body)).not.toContain(X_REFRESH + '"');

    // Google refuses the refresh token (revoked, or 7 days of a "Testing" app): unhealthy.
    s.apps.state.googleRefreshRevoked = true;
    await s.connections.checkHealth();
    const view = await s.connections.view();
    const yt = need(view.connections.find((c) => c.platform === 'youtube'));
    expect(yt.health).toBe('unhealthy');
    expect(yt.warnings.join(' ')).toMatch(/no longer accepts the login/);
    expectNoSecret(JSON.stringify(view));
    expectNoSecret(s.logs.join('\n'));
  });

  it('LinkedIn: introspects daily, warns before the 60 days end, and marks a revoked login', async () => {
    const s = await setup();
    await s.connect('linkedin');
    s.setNow(new Date(NOW.getTime() + 50 * 86_400_000));
    let view = await s.connections.view();
    let li = need(view.connections.find((c) => c.platform === 'linkedin'));
    expect(li.health).toBe('expiring');
    expect(li.warnings.join(' ')).toMatch(/expires in 10 days.*60 days and cannot be renewed/);
    await s.connections.checkHealth();
    const introspect = s.apps.callsTo('introspectToken').at(-1);
    expect(introspect?.body).toMatchObject({ client_id: LI_ID, token: LI_ACCESS });
    s.apps.state.linkedinActive = false;
    view = await s.connections.checkHealth();
    li = need(view.connections.find((c) => c.platform === 'linkedin'));
    expect(li.health).toBe('unhealthy');
    expect(s.logs.join('\n')).toMatch(/WARNING linkedin/);
    expectNoSecret(s.logs.join('\n'));
  });

  it('the test is read-only and reports the account, the quota and the X cost', async () => {
    const s = await setup();
    await s.connect('google');
    await s.connect('x');
    const before = s.apps.calls.length;
    const yt = await s.connections.apps.testConnection('google');
    expect(yt.ok).toBe(true);
    expect(yt.checks.map((c) => c.id)).toEqual(['token', 'permissions', 'account', 'quota']);
    expect(yt.checks.find((c) => c.id === 'quota')?.detail).toMatch(
      /100 uploads a day.*2026-11-02/,
    );
    const xt = await s.connections.apps.testConnection('x');
    expect(xt.checks.find((c) => c.id === 'cost')?.detail).toMatch(
      /\$0\.015 per post, \$0\.20 with a URL/,
    );
    const made = s.apps.calls.slice(before);
    expect(made.some((c) => /upload|tweets|media/.test(c.url))).toBe(false);
    expectNoSecret(JSON.stringify([yt, xt]));
  });

  it('disconnecting revokes where documented, deletes the tokens and goes back to manual', async () => {
    const s = await setup();
    await s.connect('x');
    await s.connections.setMode('x', 'api', BY);
    const res = await s.server.inject({
      method: 'DELETE',
      url: '/connections/apps/x',
      headers: { host: HOST },
      payload: { by: BY },
    });
    expect(res.statusCode).toBe(200);
    expect(s.apps.callsTo('api.x.com/2/oauth2/revoke')).toHaveLength(1);
    expect(await getAppCredential(s.db, s.brandId, 'x')).toBeNull();
    const x = res
      .json<{ connections: { platform: string; mode: string; credential: unknown }[] }>()
      .connections.find((c) => c.platform === 'x');
    expect(x).toMatchObject({ mode: 'manual', credential: null });
    // The app itself can be removed once nothing is connected through it.
    const forget = await s.server.inject({
      method: 'DELETE',
      url: '/connections/apps/x/app',
      payload: { by: BY },
    });
    expect(forget.statusCode).toBe(200);
    expect(await keychain(s).get('X_CLIENT_SECRET')).toBeNull();
  });
});

describeWithDb('own YouTube, LinkedIn and X apps: publishing', () => {
  it('YouTube: a resumable upload with the title, description, tags and privacy status', async () => {
    const s = await setup();
    await s.connect('google');
    await s.connections.setMode('youtube', 'api', BY);
    const ids = await s.post('youtube', 'video', ['video'], {
      title: 'Frozen pipes <in> 30 seconds',
    });
    await s.approveAndSchedule(ids);
    const result = await s.makePublisher().sweep();
    expect(result).toMatchObject({ published: 1, failed: 0 });
    const [start] = s.apps.callsTo('upload/youtube/v3/videos', 'POST');
    expect(start?.url).toContain('uploadType=resumable');
    expect(start?.url).toContain('part=snippet,status');
    expect(start?.headers['x-upload-content-length']).toBe(String('mp4-bytes-of-a-video'.length));
    expect(start?.headers['x-upload-content-type']).toBe('video/mp4');
    expect(start?.headers.authorization).toBe(`Bearer ${G_ACCESS}`);
    expect(start?.body).toEqual({
      snippet: {
        title: 'Frozen pipes in 30 seconds',
        description: 'Pipes by outside walls freeze first. Wrap them before the cold snap.',
        tags: ['plumbing', 'winter'],
      },
      status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
    });
    const after = need((await getPost(s.db, ids.postId)) ?? undefined);
    expect(after.publications[0]).toMatchObject({
      status: 'published',
      externalId: 'fakeVideo001',
      permalink: 'https://www.youtube.com/watch?v=fakeVideo001',
    });
  });

  it('YouTube: an interrupted upload resumes the same session instead of uploading twice', async () => {
    const s = await setup();
    await s.connect('google');
    await s.connections.setMode('youtube', 'api', BY);
    s.apps.state.youtubeInterrupt = true;
    const ids = await s.post('youtube', 'video', ['video']);
    await s.approveAndSchedule(ids);
    const first = await s.makePublisher().sweep();
    expect(first).toMatchObject({ published: 0 });
    s.setNow(new Date(NOW.getTime() + 10 * 60_000));
    const second = await s.makePublisher().sweep();
    expect(second).toMatchObject({ published: 1 });
    expect(s.apps.callsTo('upload/youtube/v3/videos', 'POST')).toHaveLength(1);
    const puts = s.apps.callsTo('upload/youtube/v3/videos', 'PUT');
    expect(puts[1]?.headers['content-range']).toBe(`bytes */${'mp4-bytes-of-a-video'.length}`);
    expect(puts[2]?.headers['content-range']).toBe(
      `bytes 4-${'mp4-bytes-of-a-video'.length - 1}/${'mp4-bytes-of-a-video'.length}`,
    );
  });

  it('LinkedIn: text, one image, several images and a video, as the member', async () => {
    const s = await setup();
    await s.connect('linkedin');
    await s.connections.setMode('linkedin', 'api', BY);
    const text = await s.post('linkedin', 'text', [], {
      text: 'Winter tip (1 of 3): #plumbing @home',
    });
    const one = await s.post('linkedin', 'image', ['image']);
    const many = await s.post('linkedin', 'carousel', ['image', 'image', 'image']);
    const video = await s.post('linkedin', 'video', ['video'], { title: 'Frozen pipes' });
    for (const ids of [text, one, many, video]) await s.approveAndSchedule(ids);
    const result = await s.makePublisher().sweep();
    expect(result).toMatchObject({ published: 4, failed: 0 });
    const posts = s.apps.callsTo('api.linkedin.com/rest/posts', 'POST');
    expect(posts).toHaveLength(4);
    for (const p of posts) {
      expect(p.headers['linkedin-version']).toBe('202611');
      expect(p.headers['x-restli-protocol-version']).toBe('2.0.0');
      expect(p.body).toMatchObject({
        author: `urn:li:person:${LI_MEMBER.sub}`,
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      });
    }
    const bodies = posts.map((p) => p.body as { commentary: string; content?: unknown });
    expect(bodies.find((b) => !b.content)?.commentary).toBe(
      'Winter tip \\(1 of 3\\): #plumbing \\@home',
    );
    expect(
      bodies.some((b) =>
        (JSON.stringify(b.content) ?? '').includes('"media":{"id":"urn:li:image:'),
      ),
    ).toBe(true);
    const multi = bodies.find((b) => (JSON.stringify(b.content) ?? '').includes('multiImage'));
    expect(
      (multi?.content as { multiImage: { images: unknown[] } }).multiImage.images,
    ).toHaveLength(3);
    expect(
      bodies.find((b) => (JSON.stringify(b.content) ?? '').includes('urn:li:video'))?.content,
    ).toEqual({
      media: { id: 'urn:li:video:fakeVideo1', title: 'Frozen pipes' },
    });
    const init = s.apps.callsTo('rest/images?action=initializeUpload')[0];
    expect(init?.body).toEqual({
      initializeUploadRequest: { owner: `urn:li:person:${LI_MEMBER.sub}` },
    });
    // The video part goes to LinkedIn's upload address without the token.
    const part = s.apps.callsTo('fake-video-part-0', 'PUT')[0];
    expect(part?.headers.authorization).toBeUndefined();
    expect(s.apps.callsTo('finalizeUpload')[0]?.body).toMatchObject({
      finalizeUploadRequest: {
        video: 'urn:li:video:fakeVideo1',
        uploadedPartIds: ['"fake-etag-0"'],
      },
    });
    const published = need((await getPost(s.db, text.postId)) ?? undefined).publications[0];
    expect(published?.externalId).toMatch(/^urn:li:share:/);
  });

  it('X: a thread chained by reply ids, media on the first post, the cost logged, resumed after a failure', async () => {
    const s = await setup();
    await s.connect('x');
    await s.connections.setMode('x', 'api', BY);
    // The third part is refused once with 429 (rate limit): nothing was created, so the next
    // attempt continues from it, without posting the first two again.
    s.apps.state.xFailAt = { n: 3, status: 429 };
    const ids = await s.post('x', 'image', ['image'], {
      thread: ['First: wrap your pipes.', 'Second: let taps drip.', 'Third: know your stopcock.'],
    });
    await s.approveAndSchedule(ids);
    const first = await s.makePublisher().sweep();
    expect(first).toMatchObject({ published: 0 });
    s.setNow(new Date(NOW.getTime() + 10 * 60_000));
    const second = await s.makePublisher().sweep();
    expect(second).toMatchObject({ published: 1 });
    const tweets = s.apps.callsTo('api.x.com/2/tweets', 'POST').map((c) => c.body);
    expect(tweets).toEqual([
      { text: 'First: wrap your pipes.', media: { media_ids: ['fake-media-1'] } },
      { text: 'Second: let taps drip.', reply: { in_reply_to_tweet_id: '1900000000000000001' } },
      {
        text: 'Third: know your stopcock.',
        reply: { in_reply_to_tweet_id: '1900000000000000002' },
      },
      {
        text: 'Third: know your stopcock.',
        reply: { in_reply_to_tweet_id: '1900000000000000002' },
      },
    ]);
    expect(s.apps.callsTo('api.x.com/2/media/upload', 'POST')).toHaveLength(1);
    expect(s.apps.callsTo('api.x.com/2/media/upload', 'POST')[0]?.body).toMatchObject({
      formFields: ['media', 'media_category'],
    });
    const pub = need((await getPost(s.db, ids.postId)) ?? undefined).publications[0];
    expect(pub).toMatchObject({
      status: 'published',
      externalId: '1900000000000000001',
      permalink: `https://x.com/${X_USER.username}/status/1900000000000000001`,
    });
    expect(s.logs.join('\n')).toMatch(/3 part\(s\).*about \$0\.045/);
    expectNoSecret(s.logs.join('\n'));
  });

  it('X: a video goes up in chunks and waits for processing', async () => {
    const s = await setup();
    await s.connect('x');
    await s.connections.setMode('x', 'api', BY);
    const ids = await s.post('x', 'video', ['video']);
    await s.approveAndSchedule(ids);
    expect(await s.makePublisher().sweep()).toMatchObject({ published: 1 });
    expect(s.apps.callsTo('media/upload/initialize')[0]?.body).toEqual({
      media_type: 'video/mp4',
      total_bytes: 'mp4-bytes-of-a-video'.length,
      media_category: 'tweet_video',
    });
    expect(s.apps.callsTo('/append')[0]?.body).toMatchObject({ segment: '0' });
    expect(s.apps.callsTo('command=STATUS')).toHaveLength(1);
    expect(s.apps.callsTo('api.x.com/2/tweets', 'POST')[0]?.body).toEqual({
      text: 'Pipes by outside walls freeze first. Wrap them before the cold snap.',
      media: { media_ids: ['fake-video-media-1'] },
    });
  });

  it('the switches hold: PUBLISHING_ENABLED off, a platform switched off, manual mode, a pause', async () => {
    const s = await setup();
    await s.connect('x');
    const ids = await s.post('x', 'text', []);
    await s.approveAndSchedule(ids);
    // Manual mode: nothing goes out.
    expect(await s.makePublisher().sweep()).toMatchObject({ published: 0 });
    await s.connections.setMode('x', 'api', BY);
    const again = await s.post('x', 'text', []);
    await s.approveAndSchedule(again);
    expect(await s.makePublisher({ enabled: false }).sweep()).toMatchObject({
      ran: false,
      published: 0,
    });
    expect(await s.makePublisher({ disabledPlatforms: ['x'] }).sweep()).toMatchObject({
      published: 0,
    });
    await s.connections.setPause('x', true, BY);
    expect(await s.makePublisher().sweep()).toMatchObject({ published: 0 });
    expect(s.apps.callsTo('api.x.com/2/tweets')).toHaveLength(0);
    await s.connections.setPause('x', false, BY);
    // Both go out now: a post follows its platform's mode at the time it is published.
    expect(await s.makePublisher().sweep()).toMatchObject({ published: 2 });
    expect(s.apps.callsTo('api.x.com/2/tweets')).toHaveLength(2);
  });

  it('a token the platform refuses while posting marks the login revoked', async () => {
    const s = await setup();
    await s.connect('linkedin');
    await s.connections.setMode('linkedin', 'api', BY);
    const ids = await s.post('linkedin', 'text', []);
    await s.approveAndSchedule(ids);
    s.apps.state.linkedinPostFail = 401;
    await s.makePublisher().sweep();
    const cred = need((await getAppCredential(s.db, s.brandId, 'linkedin')) ?? undefined);
    expect(cred.status).toBe('revoked');
    const li = need(
      (await s.connections.view()).connections.find((c) => c.platform === 'linkedin'),
    );
    expect(li.health).toBe('unhealthy');
    // The next sweep does not try again with a login LinkedIn refused.
    s.setNow(new Date(NOW.getTime() + 60 * 60_000));
    await s.makePublisher().sweep();
    expect(s.apps.callsTo('rest/posts')).toHaveLength(1);
    expectNoSecret(s.logs.join('\n'));
  });
});

describeWithDb('own YouTube, LinkedIn and X apps: a brand switch builds a new runtime', () => {
  const ROOT = resolve(import.meta.dirname, '../../../../..');
  const KEY = randomBytes(32).toString('base64');
  const configFor = (kitDir: string) =>
    loadConfig({
      DATABASE_URL: 'postgres://unused/by-these-tests',
      NODE_ENV: 'production',
      BRAND_KIT_DIR: kitDir,
      MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
      SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
      TOKEN_ENCRYPTION_KEY: KEY,
      X_REDIRECT_URI: localAppRedirectUri(PORT, 'x'),
      GOOGLE_REDIRECT_URI: localAppRedirectUri(PORT, 'google'),
    });

  it('keeps the apps saved on the page, and each brand keeps its own connection', async () => {
    const db = getDb();
    const folder = await mkdtemp(join(tmpdir(), 'sa-own-apps-'));
    try {
      const exampleKit = resolve(ROOT, 'brands/example');
      const otherKit = join(folder, 'lumen-bakery');
      await cp(exampleKit, otherKit, { recursive: true });
      const apps = createFakeApps();
      const secrets = memorySecretStore();
      const build = (kit: string) =>
        createRuntime(configFor(kit), db, {
          env: {},
          keychainKeys: [],
          log: () => undefined,
          warn: () => undefined,
          graphFetch: apps.fetch,
          secrets,
        });

      const first = await build(exampleKit);
      await first.connections.apps.saveApp('x', { clientId: X_ID, clientSecret: X_SECRET, by: BY });
      const started = await first.connections.apps.startOauth('x', BY);
      const url = new URL(started.url);
      apps.state.challenge.x = need(url.searchParams.get('code_challenge') ?? undefined);
      await first.connections.apps.completeOauth('x', {
        code: X_CODE,
        state: need(url.searchParams.get('state') ?? undefined),
        binding: started.binding,
      });

      const other = await build(otherKit);
      expect(other.brand.brand.id).not.toBe(first.brand.brand.id);
      const otherView = await other.connections.view();
      expect(otherView.ownApps.find((a) => a.provider === 'x')).toMatchObject({
        clientId: X_ID,
        source: 'keychain',
        missing: [],
      });
      expect(otherView.connections.find((c) => c.platform === 'x')?.credential).toBeNull();

      const back = await build(exampleKit);
      const x = (await back.connections.view()).connections.find((c) => c.platform === 'x');
      expect(x).toMatchObject({ health: 'healthy', credential: { profile: { id: X_USER.id } } });
      // The access token decrypts in the new runtime (same key, same brand).
      expect(await back.connections.apps.access('x')).toMatchObject({ ok: true, token: X_ACCESS });
      expect(X_REFRESH).toBeTruthy();

      await expect(other.connections.apps.forgetApp('x', BY)).rejects.toThrow(/on every brand/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe('own apps: pure helpers', () => {
  it('health: refresh-token expiry for Google, 60 days for LinkedIn, missing scopes', () => {
    const base = {
      id: 'c1',
      brandId: 'b1',
      method: 'oauth' as const,
      keyId: 'k',
      ciphertext: 'c',
      status: 'valid' as const,
      dataAccessExpiresAt: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastError: null,
      connectedBy: BY,
      connectedAt: NOW,
      platforms: ['linkedin' as const],
      profile: { id: 'm', name: 'Ana', handle: null },
    };
    const li = {
      ...base,
      provider: 'linkedin' as const,
      scopes: ['openid', 'profile', 'w_member_social'],
      expiresAt: new Date(NOW.getTime() + 2 * 86_400_000),
      refreshTokenCiphertext: null,
      refreshTokenExpiresAt: null,
    };
    expect(appHealth('linkedin', li as never, NOW)).toMatchObject({ health: 'expiring' });
    expect(appHealth('linkedin', { ...li, scopes: ['openid'] } as never, NOW)).toMatchObject({
      health: 'unhealthy',
      missingScopes: ['w_member_social'],
    });
    const g = {
      ...base,
      provider: 'google' as const,
      scopes: ['https://www.googleapis.com/auth/youtube.upload'],
      expiresAt: new Date(NOW.getTime() - 1000),
      refreshTokenCiphertext: 'r',
      refreshTokenExpiresAt: new Date(NOW.getTime() + 5 * 86_400_000),
    };
    // The access token's own expiry does not matter: it is renewed.
    const h = appHealth('google', g as never, NOW);
    expect(h.health).toBe('expiring');
    expect(h.warnings.join(' ')).toMatch(/7 days/);
    expect(appHealth('x', null, NOW).health).toBe('not_connected');
  });

  it('LinkedIn commentary escapes little-text characters but keeps hashtags', () => {
    expect(linkedInCommentary('Call (now) @Acme #plumbing # 50% off_today *really*')).toBe(
      'Call \\(now\\) \\@Acme #plumbing \\# 50% off\\_today \\*really\\*',
    );
    expect(
      linkedInPostBody({ text: 'x', title: null, altTexts: [], author: 'urn:li:person:a' }, {}),
    ).not.toHaveProperty('content');
  });

  it('YouTube tags and title stay within the documented limits', () => {
    const tags = youtubeTags(Array.from({ length: 80 }, (_, i) => `#tag-number-${i}`));
    expect(tags.join('').length).toBeLessThanOrEqual(500);
    const input = {
      text: `${'A'.repeat(150)}\nmore`,
      title: null,
      hashtags: [],
      youtube: { privacyStatus: 'private', madeForKids: null },
    } as unknown as AppPublishInput;
    const resource = youtubeVideoResource(input);
    expect(resource.snippet.title.length).toBeLessThanOrEqual(100);
    expect(resource.status).toEqual({ privacyStatus: 'private' });
  });

  it('X parts: the thread, or the text split on --- lines', () => {
    expect(xParts({ text: 'one\n---\ntwo', thread: null })).toEqual(['one', 'two']);
    expect(xParts({ text: 'ignored', thread: ['a', ' ', 'b'] })).toEqual(['a', 'b']);
  });
});
