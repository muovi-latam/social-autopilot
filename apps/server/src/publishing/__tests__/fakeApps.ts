import { createHash } from 'node:crypto';

/**
 * Fake Google (YouTube), LinkedIn and X APIs for the own-app tests (issue #46, part C): no
 * network, nothing real. They answer the requests the documented way, check what they can (the
 * client id and secret, the PKCE verifier, the bearer token) and record every call so a test can
 * read the exact request bodies. All ids and tokens are made up.
 */

export const G_ID = 'fake-google-client.apps.example';
export const G_SECRET = 'fake-google-client-secret-0001';
export const G_CODE = 'fake-google-code-0001';
export const G_ACCESS = 'ya29.fake-google-access-0001';
export const G_ACCESS_2 = 'ya29.fake-google-access-0002';
export const G_REFRESH = '1//fake-google-refresh-0001';
export const G_CHANNEL = {
  id: 'UCfakechannel0001',
  title: 'Acme Plumbing',
  handle: '@acmeplumbing',
};

export const LI_ID = 'fakelinkedinclient01';
export const LI_SECRET = 'fake-linkedin-secret-0001';
export const LI_CODE = 'fake-linkedin-code-0001';
export const LI_ACCESS = 'AQfake-linkedin-access-0001';
export const LI_MEMBER = { sub: 'fakeMember01', name: 'Ana Example' };

export const X_ID = 'fake-x-client-id-0001';
export const X_SECRET = 'fake-x-client-secret-0001';
export const X_CODE = 'fake-x-code-0001';
export const X_ACCESS = 'fake-x-access-0001';
export const X_ACCESS_2 = 'fake-x-access-0002';
export const X_REFRESH = 'fake-x-refresh-0001';
export const X_REFRESH_2 = 'fake-x-refresh-0002';
export const X_USER = {
  id: '1500000000000000001',
  name: 'Acme Plumbing',
  username: 'acmeplumbing',
};

export const APP_SECRETS = [
  G_SECRET,
  G_CODE,
  G_ACCESS,
  G_ACCESS_2,
  G_REFRESH,
  LI_SECRET,
  LI_CODE,
  LI_ACCESS,
  X_SECRET,
  X_CODE,
  X_ACCESS,
  X_ACCESS_2,
  X_REFRESH,
  X_REFRESH_2,
];

export interface AppCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** A form as an object, JSON parsed, a multipart body's field names, or a byte count. */
  body: unknown;
}

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export function createFakeApps() {
  const calls: AppCall[] = [];
  const state = {
    /** The PKCE challenges the authorize URLs carried, by provider. */
    challenge: { google: '', x: '' },
    googleScope:
      'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    googleRefreshRevoked: false,
    linkedinScope: 'openid,profile,w_member_social',
    linkedinActive: true,
    linkedinExpiresAt: 0,
    xRefresh: X_REFRESH,
    xRefreshRevoked: false,
    /** YouTube: answer the first upload with 308 (an interrupted upload). */
    youtubeInterrupt: false,
    youtubeReceived: 0,
    /** X: the n-th POST /2/tweets (1-based) fails with this status, once. */
    xFailAt: null as null | { n: number; status: number },
    tweets: 0,
    images: 0,
    linkedinPosts: 0,
    /** LinkedIn: POST /rest/posts answers this status (once). */
    linkedinPostFail: null as number | null,
  };

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const readBody = async (init: RequestInit | undefined): Promise<unknown> => {
    const b = init?.body;
    if (b === undefined || b === null) return null;
    if (b instanceof URLSearchParams) return Object.fromEntries(b);
    if (b instanceof FormData)
      return { formFields: [...b.keys()], segment: b.get('segment_index') };
    if (typeof b === 'string') {
      try {
        return JSON.parse(b);
      } catch {
        return b;
      }
    }
    if (b instanceof Uint8Array) return { bytes: b.length };
    return String(b);
  };

  const bearer = (headers: Record<string, string>) =>
    (headers.authorization ?? '').replace(/^Bearer /, '');

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers as Record<string, string>) ?? {})) {
      headers[k.toLowerCase()] = v;
    }
    const body = await readBody(init);
    calls.push({ method, url: url.toString(), headers, body });
    const form = (body ?? {}) as Record<string, string>;
    const at = `${method} ${url.host}${url.pathname}`;

    // --- Google ----------------------------------------------------------------------------
    if (at === 'POST oauth2.googleapis.com/token') {
      if (form.client_id !== G_ID || (form.client_secret && form.client_secret !== G_SECRET)) {
        return json(401, {
          error: 'invalid_client',
          error_description: 'The OAuth client was not found.',
        });
      }
      if (form.grant_type === 'authorization_code') {
        if (form.code !== G_CODE)
          return json(400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
        if (challengeOf(form.code_verifier ?? '') !== state.challenge.google) {
          return json(400, { error: 'invalid_grant', error_description: 'Invalid code verifier.' });
        }
        return json(200, {
          access_token: G_ACCESS,
          refresh_token: G_REFRESH,
          expires_in: 3599,
          scope: state.googleScope,
          token_type: 'Bearer',
        });
      }
      if (form.grant_type === 'refresh_token') {
        if (form.refresh_token !== G_REFRESH || state.googleRefreshRevoked) {
          return json(400, {
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          });
        }
        return json(200, {
          access_token: G_ACCESS_2,
          expires_in: 3599,
          scope: state.googleScope,
          token_type: 'Bearer',
        });
      }
    }
    if (at === 'POST oauth2.googleapis.com/revoke') return json(200, {});
    if (at === 'GET www.googleapis.com/youtube/v3/channels') {
      if (![G_ACCESS, G_ACCESS_2].includes(bearer(headers)))
        return json(401, { error: { code: 401, message: 'Invalid Credentials' } });
      return json(200, {
        items: [
          { id: G_CHANNEL.id, snippet: { title: G_CHANNEL.title, customUrl: G_CHANNEL.handle } },
        ],
      });
    }
    if (at === 'POST www.googleapis.com/upload/youtube/v3/videos') {
      return json(200, null, {
        location:
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=fake-session-1',
      });
    }
    if (at === 'PUT www.googleapis.com/upload/youtube/v3/videos') {
      const range = headers['content-range'] ?? '';
      if (range.startsWith('bytes */')) {
        return state.youtubeReceived > 0
          ? new Response(null, {
              status: 308,
              headers: { range: `bytes=0-${state.youtubeReceived - 1}` },
            })
          : new Response(null, { status: 308 });
      }
      if (state.youtubeInterrupt) {
        state.youtubeInterrupt = false;
        state.youtubeReceived = 4;
        return new Response(null, { status: 308, headers: { range: 'bytes=0-3' } });
      }
      return json(201, { id: 'fakeVideo001', kind: 'youtube#video' });
    }

    // --- LinkedIn --------------------------------------------------------------------------
    if (at === 'POST www.linkedin.com/oauth/v2/accessToken') {
      if (form.client_id !== LI_ID || form.client_secret !== LI_SECRET) {
        return json(401, {
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        });
      }
      if (form.code !== LI_CODE)
        return json(400, {
          error: 'invalid_request',
          error_description: 'Unable to retrieve access token',
        });
      return json(200, {
        access_token: LI_ACCESS,
        expires_in: 5_184_000,
        scope: state.linkedinScope,
      });
    }
    if (at === 'POST www.linkedin.com/oauth/v2/introspectToken') {
      if (form.client_id !== LI_ID || form.client_secret !== LI_SECRET) {
        return json(401, { error: 'invalid_client' });
      }
      if (form.token !== LI_ACCESS) return json(200, { active: false });
      return json(200, {
        active: state.linkedinActive,
        status: state.linkedinActive ? 'active' : 'revoked',
        scope: state.linkedinScope,
        ...(state.linkedinExpiresAt ? { expires_at: state.linkedinExpiresAt } : {}),
      });
    }
    if (at === 'GET api.linkedin.com/v2/userinfo') {
      if (bearer(headers) !== LI_ACCESS)
        return json(401, { message: 'Invalid access token', serviceErrorCode: 65600 });
      return json(200, LI_MEMBER);
    }
    if (at === 'POST api.linkedin.com/rest/images') {
      state.images++;
      return json(200, {
        value: {
          uploadUrlExpiresAt: 1_900_000_000_000,
          uploadUrl: `https://www.linkedin.com/dms-uploads/fake-image-${state.images}`,
          image: `urn:li:image:fakeImage${state.images}`,
        },
      });
    }
    if (method === 'PUT' && url.pathname.startsWith('/dms-uploads/fake-image-'))
      return new Response(null, { status: 201 });
    if (at === 'POST api.linkedin.com/rest/videos' && url.search.includes('initializeUpload')) {
      const size = (form as unknown as { initializeUploadRequest: { fileSizeBytes: number } })
        .initializeUploadRequest.fileSizeBytes;
      return json(200, {
        value: {
          video: 'urn:li:video:fakeVideo1',
          uploadToken: '',
          uploadInstructions: [
            {
              uploadUrl: 'https://www.linkedin.com/dms-uploads/fake-video-part-0',
              firstByte: 0,
              lastByte: size - 1,
            },
          ],
        },
      });
    }
    if (method === 'PUT' && url.pathname.startsWith('/dms-uploads/fake-video-part-')) {
      return new Response(null, { status: 200, headers: { etag: '"fake-etag-0"' } });
    }
    if (at === 'POST api.linkedin.com/rest/videos' && url.search.includes('finalizeUpload'))
      return json(200, null);
    if (
      method === 'GET' &&
      url.host === 'api.linkedin.com' &&
      url.pathname.startsWith('/rest/videos/')
    ) {
      return json(200, { status: 'AVAILABLE' });
    }
    if (at === 'POST api.linkedin.com/rest/posts') {
      if (state.linkedinPostFail) {
        const status = state.linkedinPostFail;
        state.linkedinPostFail = null;
        return json(status, { message: 'Invalid access token', serviceErrorCode: 65600, status });
      }
      state.linkedinPosts++;
      return new Response(null, {
        status: 201,
        headers: { 'x-restli-id': `urn:li:share:700000000000000000${state.linkedinPosts}` },
      });
    }

    // --- X ---------------------------------------------------------------------------------
    if (at === 'POST api.x.com/2/oauth2/token') {
      const expected = `Basic ${Buffer.from(`${X_ID}:${X_SECRET}`).toString('base64')}`;
      if (headers.authorization !== expected) {
        return json(401, {
          error: 'invalid_client',
          error_description: 'Missing valid authorization header',
        });
      }
      if (form.grant_type === 'authorization_code') {
        if (form.code !== X_CODE)
          return json(400, {
            error: 'invalid_request',
            error_description: 'Value passed for the authorization code was invalid.',
          });
        if (challengeOf(form.code_verifier ?? '') !== state.challenge.x) {
          return json(400, {
            error: 'invalid_request',
            error_description: 'Value passed for the code verifier did not match.',
          });
        }
        return json(200, {
          token_type: 'bearer',
          expires_in: 7200,
          access_token: X_ACCESS,
          scope: 'tweet.read tweet.write users.read offline.access media',
          refresh_token: X_REFRESH,
        });
      }
      if (form.grant_type === 'refresh_token') {
        if (form.refresh_token !== state.xRefresh || state.xRefreshRevoked) {
          return json(400, {
            error: 'invalid_request',
            error_description: 'Value passed for the token was invalid.',
          });
        }
        state.xRefresh = X_REFRESH_2;
        return json(200, {
          token_type: 'bearer',
          expires_in: 7200,
          access_token: X_ACCESS_2,
          refresh_token: X_REFRESH_2,
        });
      }
    }
    if (at === 'POST api.x.com/2/oauth2/revoke') return json(200, { revoked: true });
    if (at === 'GET api.x.com/2/users/me') {
      if (![X_ACCESS, X_ACCESS_2].includes(bearer(headers)))
        return json(401, {
          title: 'Unauthorized',
          type: 'about:blank',
          status: 401,
          detail: 'Unauthorized',
        });
      return json(200, { data: X_USER });
    }
    if (at === 'POST api.x.com/2/media/upload') {
      state.images++;
      return json(200, {
        data: { id: `fake-media-${state.images}`, media_key: `3_fake${state.images}` },
      });
    }
    if (at === 'POST api.x.com/2/media/upload/initialize')
      return json(200, { data: { id: 'fake-video-media-1' } });
    if (method === 'POST' && url.pathname.endsWith('/append')) return json(200, {});
    if (method === 'POST' && url.pathname.endsWith('/finalize')) {
      return json(200, {
        data: {
          id: 'fake-video-media-1',
          processing_info: { state: 'pending', check_after_secs: 1 },
        },
      });
    }
    if (at === 'GET api.x.com/2/media/upload') {
      return json(200, {
        data: { id: 'fake-video-media-1', processing_info: { state: 'succeeded' } },
      });
    }
    if (at === 'POST api.x.com/2/tweets') {
      state.tweets++;
      if (state.xFailAt && state.xFailAt.n === state.tweets) {
        const status = state.xFailAt.status;
        state.xFailAt = null;
        return json(status, {
          title: 'Service Unavailable',
          detail: 'Service Unavailable',
          type: 'about:blank',
          status,
        });
      }
      return json(201, { data: { id: `190000000000000000${state.tweets}`, text: 'ok' } });
    }

    return json(404, { error: { code: 404, message: `fake: no route for ${at}` } });
  };

  const callsTo = (fragment: string, method?: string) =>
    calls.filter((c) => c.url.includes(fragment) && (!method || c.method === method));

  return { fetch: fetch as typeof globalThis.fetch, calls, callsTo, state };
}
