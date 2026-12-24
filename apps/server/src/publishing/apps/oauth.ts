import type { OwnAppProvider, ProfileAccount } from '@social-autopilot/core';
import type { AppHttp } from './http.js';
import { basicAuth, httpError } from './http.js';
import { GraphError } from '../meta/graph.js';

/**
 * The login (OAuth 2.0 authorization code) of the company's own YouTube, LinkedIn and X apps
 * (issue #46, part C), each exactly as its platform documents it. Every call goes from this
 * server to the platform with the company's own client id and secret; nothing of Muovi Tech
 * is involved. Checked on 2026-12-23 against each platform's own documentation:
 *
 * Google (YouTube):
 * - Desktop ("installed") apps: authorization endpoint `https://accounts.google.com/o/oauth2/v2/auth`;
 *   the loopback redirect `http://127.0.0.1:port` is "the recommended mechanism" for macOS,
 *   Linux and Windows desktop apps, and `localhost` "may cause issues with client firewalls";
 *   "Always use PKCE", S256 recommended; token endpoint `https://oauth2.googleapis.com/token`
 *   with `client_id`, `client_secret` ("Optional": "Desktop apps are public clients"), `code`,
 *   `code_verifier`, `grant_type=authorization_code`, `redirect_uri`; "refresh tokens are
 *   always returned for installed applications"; the response's `scope` lists the scopes
 *   granted; refresh with `grant_type=refresh_token`; revoke with
 *   `POST https://oauth2.googleapis.com/revoke`
 *   (https://developers.google.com/identity/protocols/oauth2/native-app).
 * - Web clients may register `http://localhost:8080`-style addresses "for testing"; we send
 *   `access_type=offline` and `prompt=consent` so a web client also gets a refresh token
 *   (https://developers.google.com/identity/protocols/oauth2/web-server).
 * - "A Google Cloud Platform project with an OAuth consent screen configured for an external
 *   user type and a publishing status of "Testing" is issued a refresh token expiring in 7
 *   days" (https://developers.google.com/identity/protocols/oauth2#expiration). Apps with the
 *   Personal user type "are not subject to the OAuth user cap or 7-day test user token
 *   expiration" (https://support.google.com/cloud/answer/15549945).
 * - Scopes: `youtube.upload` for `videos.insert`
 *   (https://developers.google.com/youtube/v3/docs/videos/insert), `youtube.readonly` for
 *   `channels.list?mine=true` (https://developers.google.com/youtube/v3/docs/channels/list).
 *
 * LinkedIn (the person's own profile only):
 * - `GET https://www.linkedin.com/oauth/v2/authorization` with `response_type`, `client_id`,
 *   `redirect_uri`, `state`, `scope`; `POST https://www.linkedin.com/oauth/v2/accessToken` with
 *   `grant_type`, `code`, `client_id`, `client_secret`, `redirect_uri`; "all access tokens are
 *   issued with a 60-day lifespan"; "Programmatic refresh tokens are available for a limited
 *   set of partners"; the redirect is added "via `HTTPS`"
 *   (https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow).
 *   PKCE is documented only for native apps LinkedIn enables on request ("reach out to your
 *   point of contact at LinkedIn, and we will enable PKCE OAuth 2 flow for your app",
 *   https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow-native),
 *   so the standard flow is used: a confidential client, the secret only on this server, and
 *   the `state` bound to the browser. Whether LinkedIn accepts a plain http redirect on this
 *   computer is NOT confirmed by its documentation.
 * - Scopes: `openid` and `profile` (Sign In with LinkedIn using OpenID Connect; the member id is
 *   `sub` from `GET https://api.linkedin.com/v2/userinfo`,
 *   https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2)
 *   and `w_member_social` (Share on LinkedIn, self-serve,
 *   https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin).
 * - Token introspection: `POST https://www.linkedin.com/oauth/v2/introspectToken` with
 *   `client_id`, `client_secret`, `token`; answers `active`, `status`, `scope`, `expires_at`;
 *   valid client credentials with a token of another client answer 200 with `"active": false`
 *   (https://learn.microsoft.com/en-us/linkedin/shared/authentication/token-introspection).
 *
 * X:
 * - `https://x.com/i/oauth2/authorize` with `response_type=code`, `client_id`, `redirect_uri`
 *   (exact match), `state`, `code_challenge`, `code_challenge_method` (S256)
 *   (https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/authorization-code);
 *   the token at `POST https://api.x.com/2/oauth2/token` with `code`, `grant_type`,
 *   `client_id`, `redirect_uri`, `code_verifier`; confidential clients authenticate with Basic
 *   auth; revoke at `POST https://api.x.com/2/oauth2/revoke`
 *   (https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/user-access-token).
 *   An access token "will only stay valid for two hours unless you've used the offline.access
 *   scope", which gives a refresh token.
 * - Scopes: `tweet.read`, `tweet.write`, `users.read`, `offline.access`, and `media` ("replaces
 *   deprecated alias `media.write`; existing `media.write` tokens continue to work").
 * - Callback: "For local development, use `http://127.0.0.1` (not `localhost`)"; "URLs must
 *   match exactly" (https://docs.x.com/resources/fundamentals/developer-apps).
 * - Whether X's token response carries `scope` is not shown in its docs: when it is missing,
 *   the scopes asked for are not assumed granted, the read-only test checks them by calling.
 */

export interface OwnAppClient {
  clientId: string;
  clientSecret: string | null;
  redirectUri: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Null when the platform gave no lifetime. */
  expiresAt: Date | null;
  refreshExpiresAt: Date | null;
  /** The scopes the platform says it granted; null when its answer does not say. */
  scopes: string[] | null;
}

export interface TokenInspection {
  active: boolean;
  /** LinkedIn's `status`: active, expired or revoked. */
  status: 'active' | 'expired' | 'revoked' | null;
  scopes: string[] | null;
  expiresAt: Date | null;
}

export type ClientCheck =
  { ok: true; detail: string } | { ok: false; reason: string } | { ok: null; detail: string };

export interface OwnAppSpec {
  provider: OwnAppProvider;
  /** The platform's name, in sentences. */
  name: string;
  /** Where its settings live: client id, secret and redirect address. */
  settings: { id: string; secret: string; redirect: string };
  scopes: readonly string[];
  /** What publishing needs (the login asks for more: reading the account). */
  required: readonly string[];
  /** Whether the client secret is needed (Google desktop clients may have none). */
  secretRequired: boolean;
  /** Whether the login uses PKCE (documented for the flow we use). */
  pkce: boolean;
  /** Whether the platform gives this app a refresh token. */
  refreshes: boolean;
  authorizeUrl(client: OwnAppClient, input: { state: string; codeChallenge: string }): string;
  exchange(
    http: AppHttp,
    client: OwnAppClient,
    input: { code: string; codeVerifier: string; now?: number },
  ): Promise<TokenSet>;
  /** `now` (ms) dates the expiries the answer gives in seconds; the server's clock by default. */
  refresh(
    http: AppHttp,
    client: OwnAppClient,
    refreshToken: string,
    now?: number,
  ): Promise<TokenSet>;
  /** A check of the client id and secret alone, before any login. */
  checkClient(http: AppHttp, client: OwnAppClient): Promise<ClientCheck>;
  profile(http: AppHttp, accessToken: string): Promise<ProfileAccount>;
  /** Reads a token's state without using it (LinkedIn only documents this). */
  inspect:
    ((http: AppHttp, client: OwnAppClient, token: string) => Promise<TokenInspection>) | null;
  /** Tells the platform to forget the token, where documented. */
  revoke: ((http: AppHttp, client: OwnAppClient, token: string) => Promise<void>) | null;
}

const form = (values: Record<string, string | null | undefined>) => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) body.set(key, value);
  return body;
};

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
}

const seconds = (now: number, value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(now + value * 1000)
    : null;

/** A token response, read the same way for the three platforms (RFC 6749 §5.1). */
export function readTokens(
  body: TokenResponse | null,
  what: string,
  separator: RegExp,
  now: number = Date.now(),
): TokenSet {
  const access = body?.access_token;
  if (typeof access !== 'string' || access.length < 8) {
    throw httpError(`${what}: no access token in the response`, 'permanent');
  }
  const refresh = typeof body?.refresh_token === 'string' ? body.refresh_token : null;
  return {
    accessToken: access,
    refreshToken: refresh && refresh.length > 0 ? refresh : null,
    expiresAt: seconds(now, body?.expires_in),
    refreshExpiresAt: seconds(now, body?.refresh_token_expires_in),
    scopes:
      typeof body?.scope === 'string'
        ? body.scope
            .split(separator)
            .map((s) => s.trim())
            .filter(Boolean)
        : null,
  };
}

/**
 * The client id and secret checked at the token endpoint, with a code that cannot be valid. By
 * the OAuth 2.0 standard the server answers `invalid_client` when it does not know the client
 * or its secret, and `invalid_grant` when the client is fine but the code is not (RFC 6749
 * §5.2, https://www.rfc-editor.org/rfc/rfc6749#section-5.2). The platforms' own pages do not
 * describe this check, so an answer other than those two says "not checked" rather than guess.
 */
async function probeTokenEndpoint(
  http: AppHttp,
  input: { url: string; body: URLSearchParams; headers?: Record<string, string>; name: string },
): Promise<ClientCheck> {
  try {
    await http.request({
      method: 'POST',
      url: input.url,
      headers: { ...FORM, ...(input.headers ?? {}) },
      body: input.body,
      what: `${input.name} client check`,
    });
    return { ok: null, detail: `${input.name} answered without an error; the login will tell.` };
  } catch (error) {
    if (!(error instanceof GraphError)) throw error;
    if (error.transient) throw error;
    const text = error.message;
    if (/invalid_client|unauthorized_client/i.test(text) || error.details.status === 401) {
      return {
        ok: false,
        reason: `${input.name} did not accept this client id and secret together. Copy both again from your app's settings.`,
      };
    }
    if (/invalid_grant|invalid_request/i.test(text)) {
      return {
        ok: true,
        detail: `${input.name} knows this client: it refused only the test code, as it should.`,
      };
    }
    return {
      ok: null,
      detail: `${input.name}'s answer did not say whether the client is right; the login will tell.`,
    };
  }
}

const PROBE_CODE = 'social-autopilot-client-check';

// --- Google (YouTube) -------------------------------------------------------------------------

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const;

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

export const google: OwnAppSpec = {
  provider: 'google',
  name: 'Google',
  settings: {
    id: 'GOOGLE_CLIENT_ID',
    secret: 'GOOGLE_CLIENT_SECRET',
    redirect: 'GOOGLE_REDIRECT_URI',
  },
  scopes: GOOGLE_SCOPES,
  required: ['https://www.googleapis.com/auth/youtube.upload'],
  secretRequired: false,
  pkce: true,
  refreshes: true,
  authorizeUrl(client, { state, codeChallenge }) {
    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  },
  async exchange(http, client, { code, codeVerifier, now }) {
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: GOOGLE_TOKEN,
      headers: FORM,
      body: form({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code,
        code_verifier: codeVerifier,
        grant_type: 'authorization_code',
        redirect_uri: client.redirectUri,
      }),
      what: 'Google code exchange',
    });
    return readTokens(response.body, 'Google code exchange', /\s+/, now);
  },
  async refresh(http, client, refreshToken, now) {
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: GOOGLE_TOKEN,
      headers: FORM,
      body: form({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      what: 'Google token refresh',
    });
    return readTokens(response.body, 'Google token refresh', /\s+/, now);
  },
  checkClient: (http, client) =>
    probeTokenEndpoint(http, {
      url: GOOGLE_TOKEN,
      name: 'Google',
      body: form({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code: PROBE_CODE,
        code_verifier: 'x'.repeat(43),
        grant_type: 'authorization_code',
        redirect_uri: client.redirectUri,
      }),
    }),
  async profile(http, accessToken) {
    // channels.list with mine=true: "only return channels owned by the authenticated user"
    // (https://developers.google.com/youtube/v3/docs/channels/list). 1 quota unit.
    const response = await http.request<{
      items?: { id?: string; snippet?: { title?: string; customUrl?: string } }[];
    }>({
      method: 'GET',
      url: 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      bearer: accessToken,
      what: 'YouTube channel',
    });
    const channel = response.body?.items?.[0];
    if (!channel?.id) {
      throw httpError(
        'this Google account has no YouTube channel: create one, then connect again',
        'permanent',
      );
    }
    return {
      id: channel.id,
      name: channel.snippet?.title ?? channel.id,
      handle: channel.snippet?.customUrl ?? null,
    };
  },
  inspect: null,
  async revoke(http, _client, token) {
    await http.request({
      method: 'POST',
      url: 'https://oauth2.googleapis.com/revoke',
      headers: FORM,
      body: form({ token }),
      what: 'Google revoke',
    });
  },
};

// --- LinkedIn (personal profile) -----------------------------------------------------------

export const LINKEDIN_SCOPES = ['openid', 'profile', 'w_member_social'] as const;
const LINKEDIN_TOKEN = 'https://www.linkedin.com/oauth/v2/accessToken';

export const linkedin: OwnAppSpec = {
  provider: 'linkedin',
  name: 'LinkedIn',
  settings: {
    id: 'LINKEDIN_CLIENT_ID',
    secret: 'LINKEDIN_CLIENT_SECRET',
    redirect: 'LINKEDIN_REDIRECT_URI',
  },
  scopes: LINKEDIN_SCOPES,
  required: ['w_member_social'],
  secretRequired: true,
  pkce: false,
  refreshes: false,
  authorizeUrl(client, { state }) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      state,
      scope: LINKEDIN_SCOPES.join(' '),
    });
    return `https://www.linkedin.com/oauth/v2/authorization?${params}`;
  },
  async exchange(http, client, { code, now }) {
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: LINKEDIN_TOKEN,
      headers: FORM,
      body: form({
        grant_type: 'authorization_code',
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: client.redirectUri,
      }),
      what: 'LinkedIn code exchange',
    });
    // LinkedIn's `scope` is documented as "space-delimited"; its introspection says
    // "comma-separated": both are read.
    return readTokens(response.body, 'LinkedIn code exchange', /[\s,]+/, now);
  },
  async refresh(http, client, refreshToken, now) {
    // Only for apps LinkedIn gave refresh tokens to
    // (https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens).
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: LINKEDIN_TOKEN,
      headers: FORM,
      body: form({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }),
      what: 'LinkedIn token refresh',
    });
    return readTokens(response.body, 'LinkedIn token refresh', /[\s,]+/, now);
  },
  async checkClient(http, client) {
    try {
      const inspection = await introspectLinkedIn(http, client, PROBE_CODE);
      return {
        ok: true,
        detail: `LinkedIn accepted this client id and secret (it answered for a test token: ${inspection.active ? 'active' : 'not active'}, as expected).`,
      };
    } catch (error) {
      if (!(error instanceof GraphError) || error.transient) throw error;
      // LinkedIn documents the answer for valid credentials (200), not the one for wrong ones:
      // 401 and `invalid_client` are read as a refusal, anything else as "not checked".
      if (error.details.status === 401 || /invalid_client/i.test(error.message)) {
        return {
          ok: false,
          reason:
            "LinkedIn did not accept this client id and secret together. Copy both again from your app's settings.",
        };
      }
      return {
        ok: null,
        detail: "LinkedIn's answer did not say whether the client is right; the login will tell.",
      };
    }
  },
  async profile(http, accessToken) {
    const response = await http.request<{ sub?: string; name?: string }>({
      method: 'GET',
      url: 'https://api.linkedin.com/v2/userinfo',
      bearer: accessToken,
      what: 'LinkedIn profile',
    });
    const sub = response.body?.sub;
    if (!sub) throw httpError('LinkedIn returned no member id (sub)', 'permanent');
    return { id: sub, name: response.body?.name ?? sub, handle: null };
  },
  inspect: (http, client, token) => introspectLinkedIn(http, client, token),
  // LinkedIn documents no revocation call for this flow: disconnecting deletes the token here.
  revoke: null,
};

async function introspectLinkedIn(
  http: AppHttp,
  client: OwnAppClient,
  token: string,
): Promise<TokenInspection> {
  const response = await http.request<{
    active?: unknown;
    status?: unknown;
    scope?: unknown;
    expires_at?: unknown;
  }>({
    method: 'POST',
    url: 'https://www.linkedin.com/oauth/v2/introspectToken',
    headers: FORM,
    body: form({ client_id: client.clientId, client_secret: client.clientSecret, token }),
    what: 'LinkedIn token introspection',
  });
  const body = response.body ?? {};
  const status =
    body.status === 'active' || body.status === 'expired' || body.status === 'revoked'
      ? body.status
      : null;
  return {
    active: body.active === true,
    status,
    scopes:
      typeof body.scope === 'string'
        ? body.scope
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : null,
    expiresAt:
      typeof body.expires_at === 'number' && body.expires_at > 0
        ? new Date(body.expires_at * 1000)
        : null,
  };
}

// --- X ------------------------------------------------------------------------------------------

export const X_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'offline.access',
  'media',
] as const;
const X_TOKEN = 'https://api.x.com/2/oauth2/token';

/** Basic auth for a confidential client; the client id in the body for a public one. */
const xAuth = (client: OwnAppClient) =>
  client.clientSecret
    ? {
        headers: { ...FORM, authorization: basicAuth(client.clientId, client.clientSecret) },
        id: null,
      }
    : { headers: FORM, id: client.clientId };

export const x: OwnAppSpec = {
  provider: 'x',
  name: 'X',
  settings: { id: 'X_CLIENT_ID', secret: 'X_CLIENT_SECRET', redirect: 'X_REDIRECT_URI' },
  scopes: X_SCOPES,
  required: ['tweet.write', 'media'],
  secretRequired: false,
  pkce: true,
  refreshes: true,
  authorizeUrl(client, { state, codeChallenge }) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      scope: X_SCOPES.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return `https://x.com/i/oauth2/authorize?${params}`;
  },
  async exchange(http, client, { code, codeVerifier, now }) {
    const auth = xAuth(client);
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: X_TOKEN,
      headers: auth.headers,
      body: form({
        code,
        grant_type: 'authorization_code',
        client_id: auth.id,
        redirect_uri: client.redirectUri,
        code_verifier: codeVerifier,
      }),
      what: 'X code exchange',
    });
    return readTokens(response.body, 'X code exchange', /\s+/, now);
  },
  async refresh(http, client, refreshToken, now) {
    const auth = xAuth(client);
    const response = await http.request<TokenResponse>({
      method: 'POST',
      url: X_TOKEN,
      headers: auth.headers,
      body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: auth.id }),
      what: 'X token refresh',
    });
    return readTokens(response.body, 'X token refresh', /\s+/, now);
  },
  async checkClient(http, client) {
    if (!client.clientSecret) {
      return {
        ok: null,
        detail:
          'A client without a secret (a public client) cannot be checked before the login; the login will tell.',
      };
    }
    const auth = xAuth(client);
    return probeTokenEndpoint(http, {
      url: X_TOKEN,
      name: 'X',
      headers: auth.headers,
      body: form({
        code: PROBE_CODE,
        grant_type: 'authorization_code',
        redirect_uri: client.redirectUri,
        code_verifier: 'x'.repeat(43),
      }),
    });
  },
  async profile(http, accessToken) {
    // GET /2/users/me: "Retrieves details of the authenticated user"
    // (https://docs.x.com/x-api/users/user-lookup-me). X's pricing lists "User: Read | $0.010
    // per resource"; whether it applies to /users/me is not stated, so it is called only when
    // connecting and in the test a person runs, never by the daily check.
    const response = await http.request<{
      data?: { id?: string; name?: string; username?: string };
    }>({
      method: 'GET',
      url: 'https://api.x.com/2/users/me',
      bearer: accessToken,
      what: 'X account',
    });
    const user = response.body?.data;
    if (!user?.id) throw httpError('X returned no user id', 'permanent');
    return { id: user.id, name: user.name ?? user.id, handle: user.username ?? null };
  },
  inspect: null,
  async revoke(http, client, token) {
    const auth = xAuth(client);
    await http.request({
      method: 'POST',
      url: 'https://api.x.com/2/oauth2/revoke',
      headers: auth.headers,
      body: form({ token, client_id: auth.id }),
      what: 'X revoke',
    });
  },
};

export const OWN_APP_SPECS: Record<OwnAppProvider, OwnAppSpec> = { google, linkedin, x };
