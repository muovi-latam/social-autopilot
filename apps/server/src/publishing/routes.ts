import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Publication } from '@social-autopilot/core';
import {
  disconnectBodySchema,
  forgetMetaAppBodySchema,
  oauthStartBodySchema,
  ownAppProviderSchema,
  saveOwnAppBodySchema,
  pasteTokenBodySchema,
  pauseBodySchema,
  platformSchema,
  removeVersionSongBodySchema,
  retryPublishBodySchema,
  saveMetaAppBodySchema,
  selectPageBodySchema,
  setModeBodySchema,
  setVersionSongBodySchema,
} from '@social-autopilot/core';
import { StoreError } from '../store/errors.js';
import type { Connections } from './connections.js';
import { isLocalRedirect } from './connections.js';
import type { OwnAppProvider } from '@social-autopilot/core';
import type { SignedFile } from './setup.js';
import type { VersionSongs } from './versionSongs.js';

/**
 * Connections (issue #23) and publications (issue #12). No route ever returns a token, a
 * ciphertext or a secret; the OAuth callback answers with a redirect to the web app and the
 * login session's id, never the code or the token.
 *
 * TODO(auth): like every route of this API, the names in `by` are taken as given.
 */
export interface PublishingRoutesDeps {
  connections: Connections;
  /** Instagram catalog songs on Reel versions; the routes are left out without it. */
  songs?: VersionSongs;
  /** Whether the login cookie must be `Secure` (the redirect URI is https). */
  secureCookie: boolean;
  /** Where the web app lives, for the redirect after Facebook Login. */
  webPath: string;
  listPublications(postId: string): Promise<Publication[] | null>;
  retry(postId: string, by: string): Promise<void>;
  openSigned(input: {
    fileId: string;
    ext: string;
    postId: string;
    exp: string;
    sig: string;
  }): Promise<SignedFile | null>;
}

export const OAUTH_COOKIE = 'sa_meta_oauth';
/** The login cookie of an own app (issue #46, part C): one per provider, like Meta's. */
export const appOauthCookie = (provider: OwnAppProvider) => `sa_${provider}_oauth`;

const PROVIDER_NAME: Record<OwnAppProvider, string> = {
  google: 'Google',
  linkedin: 'LinkedIn',
  x: 'X',
};

const platformParams = z.object({ platform: platformSchema });
const providerParams = z.object({ provider: ownAppProviderSchema });
const idParams = z.object({ id: z.string().uuid() });
const versionParams = z.object({ id: z.string().uuid(), versionId: z.string().uuid() });
const songQuery = z.object({ q: z.string().max(100).optional() });
const callbackQuery = z.object({
  code: z.string().max(4096).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(200).optional(),
  error_reason: z.string().max(200).optional(),
});
const signedParams = z.object({ name: z.string().regex(/^[0-9a-f-]{36}\.(png|jpg|mp4)$/) });
const signedQuery = z.object({
  post: z.string().uuid(),
  exp: z.string().max(20),
  sig: z.string().max(100),
});

function cookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

export function registerPublishingRoutes(app: FastifyInstance, deps: PublishingRoutesDeps): void {
  const setCookie = (value: string, maxAge: number, name = OAUTH_COOKIE) =>
    [
      `${name}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
      ...(deps.secureCookie ? ['Secure'] : []),
    ].join('; ');

  app.get('/connections', async () => deps.connections.view());

  app.put('/connections/:platform/mode', async (request) => {
    const { platform } = platformParams.parse(request.params);
    const body = setModeBodySchema.parse(request.body ?? {});
    return deps.connections.setMode(platform, body.mode, body.by);
  });

  /** Pause or resume one platform; scheduled posts stay scheduled. */
  app.put('/connections/:platform/pause', async (request) => {
    const { platform } = platformParams.parse(request.params);
    const body = pauseBodySchema.parse(request.body ?? {});
    return deps.connections.setPause(platform, body.paused, body.by);
  });

  /** Pause or resume publishing for the whole brand. */
  app.put('/connections/pause', async (request) => {
    const body = pauseBodySchema.parse(request.body ?? {});
    return deps.connections.setPause(null, body.paused, body.by);
  });

  /**
   * Starts Facebook Login: returns the dialog URL and sets an HttpOnly cookie that binds the
   * login to this browser. The `state` in the URL is random and stored only as a hash.
   */
  app.post('/connections/meta/oauth/start', async (request, reply) => {
    const body = oauthStartBodySchema.parse(request.body ?? {});
    // The login's cookie must be set where Facebook sends the person back: on the local app
    // that is localhost, which another name of this computer (127.0.0.1) does not share.
    const redirect = deps.connections.redirectUri();
    if (redirect && isLocalRedirect(redirect)) {
      const expected = new URL(redirect).host;
      const host = (request.headers.host ?? '').toLowerCase();
      if (host !== expected) {
        throw new StoreError(
          'conflict',
          `open this page at http://${expected}/#/connections to connect: Facebook Login comes back to that address`,
        );
      }
    }
    const started = await deps.connections.startOauth(body.by);
    reply.header('set-cookie', setCookie(started.binding, started.maxAgeSeconds));
    reply.header('cache-control', 'no-store');
    return { url: started.url };
  });

  /**
   * Facebook sends the person back here (META_REDIRECT_URI). Refused unless `state` matches a
   * login started from this browser in the last 15 minutes. Redirects to the web app's
   * Connections page, with the session to pick a Page in, or with the reason it failed.
   */
  app.get('/connections/meta/callback', async (request, reply) => {
    const query = callbackQuery.parse(request.query ?? {});
    const target = (params: Record<string, string>) =>
      `${deps.webPath}#/connections?${new URLSearchParams(params)}`;
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    try {
      const sessionId = await deps.connections.completeOauth({
        code: query.error ? undefined : query.code,
        state: query.state,
        binding: cookie(request, OAUTH_COOKIE),
      });
      return reply.redirect(target({ oauth: sessionId }), 303);
    } catch (error) {
      const message =
        error instanceof StoreError ? error.message : 'Facebook Login could not be completed';
      if (!(error instanceof StoreError)) app.log.error({ err: error }, 'oauth callback failed');
      reply.header('set-cookie', setCookie('', 0));
      return reply.redirect(target({ oauthError: message }), 303);
    }
  });

  app.get('/connections/meta/sessions/:id', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    reply.header('cache-control', 'no-store');
    return deps.connections.getSession(id, cookie(request, OAUTH_COOKIE));
  });

  app.post('/connections/meta/sessions/:id/select', async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const body = selectPageBodySchema.parse(request.body ?? {});
    const result = await deps.connections.selectPage(
      id,
      cookie(request, OAUTH_COOKIE),
      body.pageId,
      body.by,
    );
    reply.header('set-cookie', setCookie('', 0));
    return result;
  });

  /** A long-lived Page token pasted in (a system user's), checked with debug_token first. */
  app.post('/connections/meta/token', async (request) => {
    const body = pasteTokenBodySchema.parse(request.body ?? {});
    return deps.connections.pasteToken(body.token, body.by);
  });

  /**
   * The company's own Meta app (issue #46): the App ID and App secret, checked with Meta and
   * kept in the keychain. The secret is never returned, not even masked.
   */
  app.put('/connections/meta/app', async (request, reply) => {
    const body = saveMetaAppBodySchema.parse(request.body ?? {});
    reply.header('cache-control', 'no-store');
    return deps.connections.saveMetaApp(body);
  });

  app.delete('/connections/meta/app', async (request) => {
    const body = forgetMetaAppBodySchema.parse(request.body ?? {});
    return deps.connections.forgetMetaApp(body.by);
  });

  /** Read-only checks of the connection: nothing is created or published. */
  app.post('/connections/meta/test', async () => deps.connections.testConnection());

  /** Searches Instagram's catalog songs (Meta's Audio API). */
  app.get('/connections/meta/songs', async (request, reply) => {
    const { q } = songQuery.parse(request.query ?? {});
    reply.header('cache-control', 'no-store');
    return { songs: await deps.connections.searchSongs(q ?? '') };
  });

  /** Checks the token now (the worker does it daily). */
  app.post('/connections/meta/check', async () => deps.connections.checkHealth());

  /** Disconnect: deletes the stored token; Instagram and Facebook go back to manual. */
  app.delete('/connections/meta', async (request) => {
    const body = disconnectBodySchema.parse(request.body ?? {});
    return deps.connections.disconnect(body.by);
  });

  // --- The company's own YouTube, LinkedIn and X apps (issue #46, part C) ------------------
  // The same shape as Meta's routes: no route returns a token or a secret; the callback answers
  // with a redirect to the web app, never the code or the token.
  const apps = deps.connections.apps;

  /** The client id and secret, checked with the platform and kept in the keychain. */
  app.put('/connections/apps/:provider/app', async (request, reply) => {
    const { provider } = providerParams.parse(request.params);
    const body = saveOwnAppBodySchema.parse(request.body ?? {});
    reply.header('cache-control', 'no-store');
    const checked = await apps.saveApp(provider, body);
    return { checked, connections: await deps.connections.view() };
  });

  app.delete('/connections/apps/:provider/app', async (request) => {
    const { provider } = providerParams.parse(request.params);
    const body = forgetMetaAppBodySchema.parse(request.body ?? {});
    await apps.forgetApp(provider, body.by);
    return deps.connections.view();
  });

  /** Starts the platform's login: its URL, and an HttpOnly cookie binding it to this browser. */
  app.post('/connections/apps/:provider/oauth/start', async (request, reply) => {
    const { provider } = providerParams.parse(request.params);
    const body = oauthStartBodySchema.parse(request.body ?? {});
    const redirect = apps.redirectUri(provider);
    if (redirect && isLocalRedirect(redirect)) {
      const expected = new URL(redirect).host;
      const host = (request.headers.host ?? '').toLowerCase();
      if (host !== expected) {
        throw new StoreError(
          'conflict',
          `open this page at http://${expected}/#/connections to connect: the ${PROVIDER_NAME[provider]} login comes back to that address`,
        );
      }
    }
    const started = await apps.startOauth(provider, body.by);
    reply.header(
      'set-cookie',
      setCookie(started.binding, started.maxAgeSeconds, appOauthCookie(provider)),
    );
    reply.header('cache-control', 'no-store');
    return { url: started.url };
  });

  /** The platform sends the person back here; refused unless `state` matches this browser's login. */
  app.get('/connections/apps/:provider/callback', async (request, reply) => {
    const { provider } = providerParams.parse(request.params);
    const query = callbackQuery.parse(request.query ?? {});
    const target = (params: Record<string, string>) =>
      `${deps.webPath}#/connections?${new URLSearchParams({ app: provider, ...params })}`;
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    reply.header('set-cookie', setCookie('', 0, appOauthCookie(provider)));
    try {
      const profile = await apps.completeOauth(provider, {
        code: query.error ? undefined : query.code,
        state: query.state,
        binding: cookie(request, appOauthCookie(provider)),
      });
      return reply.redirect(target({ connected: profile.name }), 303);
    } catch (error) {
      const message =
        error instanceof StoreError
          ? error.message
          : `the ${PROVIDER_NAME[provider]} login could not be completed`;
      if (!(error instanceof StoreError))
        app.log.error({ err: error }, 'app oauth callback failed');
      return reply.redirect(target({ appError: message }), 303);
    }
  });

  /** Read-only checks: nothing is created or published. */
  app.post('/connections/apps/:provider/test', async (request) => {
    const { provider } = providerParams.parse(request.params);
    return apps.testConnection(provider);
  });

  /** Checks (and renews where allowed) every login now; the worker does it daily. */
  app.post('/connections/apps/:provider/check', async () => deps.connections.checkHealth());

  /** Disconnect: the stored tokens are deleted (and revoked where documented); manual again. */
  app.delete('/connections/apps/:provider', async (request) => {
    const { provider } = providerParams.parse(request.params);
    const body = disconnectBodySchema.parse(request.body ?? {});
    await apps.disconnect(provider, body.by);
    return deps.connections.view();
  });

  const songs = deps.songs;
  if (songs) {
    app.get('/posts/:id/versions/:versionId/song', async (request) => {
      const { id, versionId } = versionParams.parse(request.params);
      return { song: await songs.get(id, versionId) };
    });
    app.put('/posts/:id/versions/:versionId/song', async (request) => {
      const { id, versionId } = versionParams.parse(request.params);
      const body = setVersionSongBodySchema.parse(request.body ?? {});
      return { song: await songs.set(id, versionId, body.audioId, body.by) };
    });
    app.delete('/posts/:id/versions/:versionId/song', async (request) => {
      const { id, versionId } = versionParams.parse(request.params);
      const body = removeVersionSongBodySchema.parse(request.body ?? {});
      await songs.remove(id, versionId, body.by);
      return { song: null };
    });
  }

  app.get('/posts/:id/publications', async (request) => {
    const { id } = idParams.parse(request.params);
    const publications = await deps.listPublications(id);
    if (!publications) throw new StoreError('not_found', `post ${id} not found`);
    return { publications };
  });

  /** Tries a failed post again: queued at once, the post scheduled again. 409 unless failed. */
  app.post('/posts/:id/publish/retry', async (request) => {
    const { id } = idParams.parse(request.params);
    const body = retryPublishBodySchema.parse(request.body ?? {});
    await deps.retry(id, body.by);
    return { publications: (await deps.listPublications(id)) ?? [] };
  });

  /**
   * A rendered file for the platform to fetch, by signed, expiring URL (publishing/signedMedia.ts).
   * Any problem is a plain 404, so the URL says nothing to someone guessing.
   */
  app.get('/public/renders/:name', async (request, reply) => {
    const params = signedParams.safeParse(request.params);
    const query = signedQuery.safeParse(request.query ?? {});
    if (!params.success || !query.success) return reply.code(404).send({ error: 'not found' });
    const [fileId = '', ext = ''] = params.data.name.split('.');
    const file = await deps.openSigned({
      fileId,
      ext,
      postId: query.data.post,
      exp: query.data.exp,
      sig: query.data.sig,
    });
    if (!file) return reply.code(404).send({ error: 'not found' });
    reply
      .header('content-type', file.contentType)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'no-referrer');
    if (file.size !== null) reply.header('content-length', String(file.size));
    return reply.send(file.body);
  });
}
