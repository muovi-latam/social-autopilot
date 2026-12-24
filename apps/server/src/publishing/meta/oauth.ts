import { createHash, randomBytes } from 'node:crypto';
import type { ConnectedAccount } from '@social-autopilot/core';
import type { GraphClient } from './graph.js';
import { GraphError } from './graph.js';

/**
 * Facebook Login and token inspection for the Meta connection (issue #23).
 *
 * Checked on 2026-12-23 against Meta's documentation:
 * - Login dialog `https://www.facebook.com/<version>/dialog/oauth` with `client_id`,
 *   `redirect_uri`, `state`, `response_type=code`, `scope`; code exchange
 *   `GET https://graph.facebook.com/<version>/oauth/access_token` with `client_id`,
 *   `redirect_uri`, `client_secret`, `code`
 *   (https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow).
 * - PKCE: Meta documents `code_challenge` (S256 recommended), `code_challenge_method`, `nonce` and
 *   `code_verifier` for the authorization-code flow with OpenID Connect, where `scope` must
 *   include `openid`
 *   (https://developers.facebook.com/documentation/facebook-login/guides/advanced/oidc-token).
 *   We send them, with `openid` added to the scopes, and still send `client_secret` from the
 *   server: PKCE on top of a confidential client.
 * - Long-lived user token: `GET oauth/access_token?grant_type=fb_exchange_token&client_id&
 *   client_secret&fb_exchange_token`, "generally lasts about 60 days"; Page tokens obtained
 *   with it from `/{user-id}/accounts` "do not have an expiration date"
 *   (https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived).
 * - Pages and their Instagram account: `GET /me/accounts`, the Page field
 *   `instagram_business_account`; permissions `instagram_basic`, `pages_show_list`
 *   (https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/get-started).
 * - `GET /debug_token?input_token=…` with an app access token: `data.is_valid`, `expires_at`,
 *   `data_access_expires_at`, `scopes`, `granular_scopes`, `user_id`, `profile_id` ("for
 *   impersonated access tokens, the ID of the page this token contains"), `error`
 *   (https://developers.facebook.com/docs/graph-api/reference/debug_token). The page does not
 *   say what `expires_at: 0` means, and does not list `type`; we read 0 or a missing value as
 *   "no expiry given" (an assumption, not documented) and use `type` only when present.
 * - Permissions to publish: Instagram `instagram_basic`, `instagram_content_publish`,
 *   `pages_read_engagement` (https://developers.facebook.com/docs/instagram-platform/content-publishing);
 *   Facebook Page posts `pages_manage_posts`, `pages_read_engagement` (and `publish_video` for
 *   videos) (https://developers.facebook.com/docs/pages-api/posts).
 */

/** What Facebook Login asks for. `openid` is there for PKCE (see above). */
export const META_SCOPES = [
  'openid',
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'publish_video',
  'instagram_basic',
  'instagram_content_publish',
] as const;

/** The permissions each platform needs to publish. */
export const REQUIRED_SCOPES = {
  instagram: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'],
  facebook: ['pages_manage_posts', 'pages_read_engagement'],
} as const;

export interface MetaApp {
  appId: string;
  appSecret: string;
  redirectUri: string;
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
/** S256: base64url(SHA-256(verifier)). */
export const pkceChallenge = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url');

export function authorizeUrl(
  graph: GraphClient,
  app: MetaApp,
  input: { state: string; codeChallenge: string; nonce: string },
): string {
  return graph.url('dialog/oauth', {
    client_id: app.appId,
    redirect_uri: app.redirectUri,
    state: input.state,
    response_type: 'code',
    scope: META_SCOPES.join(','),
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
    nonce: input.nonce,
  });
}

interface TokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
}

const requireToken = (body: TokenResponse, what: string) => {
  if (typeof body.access_token !== 'string' || body.access_token.length < 10) {
    throw new GraphError(`${what}: no access token in the response`, 'permanent', {
      status: null,
      code: null,
      subcode: null,
      ambiguous: false,
    });
  }
  return body.access_token;
};

/** The login's code, for a short-lived user token. */
export async function exchangeCode(
  graph: GraphClient,
  app: MetaApp,
  input: { code: string; codeVerifier: string },
): Promise<string> {
  const body = await graph.get<TokenResponse>(
    'oauth/access_token',
    {
      client_id: app.appId,
      client_secret: app.appSecret,
      redirect_uri: app.redirectUri,
      code: input.code,
      code_verifier: input.codeVerifier,
    },
    null,
  );
  return requireToken(body, 'code exchange');
}

/** A short-lived user token, for a long-lived one (about 60 days). */
export async function longLivedUserToken(
  graph: GraphClient,
  app: Pick<MetaApp, 'appId' | 'appSecret'>,
  shortLived: string,
): Promise<{ token: string; expiresIn: number | null }> {
  const body = await graph.get<TokenResponse>(
    'oauth/access_token',
    {
      grant_type: 'fb_exchange_token',
      client_id: app.appId,
      client_secret: app.appSecret,
      fb_exchange_token: shortLived,
    },
    null,
  );
  return {
    token: requireToken(body, 'long-lived token exchange'),
    expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
  };
}

interface PageRow {
  id: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: { id: string; username?: string };
}

export interface ManagedPage extends ConnectedAccount {
  /** Only kept in memory, never returned by a route or stored in plain text. */
  accessToken: string | null;
}

const toPage = (row: PageRow): ManagedPage => ({
  pageId: row.id,
  pageName: row.name ?? row.id,
  igUserId: row.instagram_business_account?.id ?? null,
  igUsername: row.instagram_business_account?.username ?? null,
  accessToken: row.access_token ?? null,
});

/** The Pages the user manages, with their Page tokens and linked Instagram accounts. */
export async function listManagedPages(
  graph: GraphClient,
  userToken: string,
): Promise<ManagedPage[]> {
  const pages: ManagedPage[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const body = await graph.get<{
      data?: PageRow[];
      paging?: { cursors?: { after?: string }; next?: string };
    }>(
      'me/accounts',
      {
        fields: 'id,name,access_token,instagram_business_account{id,username}',
        limit: 100,
        ...(after ? { after } : {}),
      },
      userToken,
    );
    pages.push(...(body.data ?? []).map(toPage));
    after = body.paging?.next ? body.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return pages;
}

/** The Page a Page token is for (`/me` with a Page token is the Page). */
export async function pageOfToken(graph: GraphClient, pageToken: string): Promise<ManagedPage> {
  const row = await graph.get<PageRow>(
    'me',
    { fields: 'id,name,instagram_business_account{id,username}' },
    pageToken,
  );
  return { ...toPage(row), accessToken: null };
}

export interface TokenInfo {
  isValid: boolean;
  type: string | null;
  appId: string | null;
  scopes: string[];
  /** Null when no expiry is given (0 or missing). */
  expiresAt: Date | null;
  dataAccessExpiresAt: Date | null;
  profileId: string | null;
  userId: string | null;
  /** The platform's own reason, when it says the token is not valid. */
  error: string | null;
}

interface DebugTokenResponse {
  data?: {
    app_id?: string;
    type?: string;
    is_valid?: boolean;
    expires_at?: number;
    data_access_expires_at?: number;
    scopes?: string[];
    profile_id?: string;
    user_id?: string;
    error?: { message?: string; code?: number };
  };
}

const fromUnix = (value: number | undefined) =>
  typeof value === 'number' && value > 0 ? new Date(value * 1000) : null;

/** Inspects a token with the app's own token (`<app id>|<app secret>`). */
export async function debugToken(
  graph: GraphClient,
  app: Pick<MetaApp, 'appId' | 'appSecret'>,
  token: string,
): Promise<TokenInfo> {
  const body = await graph.get<DebugTokenResponse>(
    'debug_token',
    { input_token: token },
    `${app.appId}|${app.appSecret}`,
  );
  const data = body.data ?? {};
  return {
    isValid: data.is_valid === true,
    type: data.type ?? null,
    appId: data.app_id ?? null,
    scopes: Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [],
    expiresAt: fromUnix(data.expires_at),
    dataAccessExpiresAt: fromUnix(data.data_access_expires_at),
    profileId: data.profile_id ?? null,
    userId: data.user_id ?? null,
    error: data.error?.message ?? null,
  };
}

// --- The company's own app (issue #46, part B) -----------------------------------------------

/**
 * Checks an App ID and App secret together, from this server only: `debug_token` on the app's
 * own token (`<app id>|<app secret>`), sent as both the token inspected and the caller. Meta
 * documents passing "your app ID and app secret as the `access_token` parameter" in
 * server-to-server calls only
 * (https://developers.facebook.com/docs/facebook-login/guides/access-tokens), and `debug_token`
 * answers with `is_valid`, `app_id` and `application`, the app's name
 * (https://developers.facebook.com/docs/graph-api/reference/debug_token). A wrong secret is
 * refused by Meta with an error; we turn either outcome into a plain sentence.
 */
export async function checkAppCredentials(
  graph: GraphClient,
  app: Pick<MetaApp, 'appId' | 'appSecret'>,
): Promise<{ ok: true; appName: string | null } | { ok: false; reason: string }> {
  const appToken = `${app.appId}|${app.appSecret}`;
  let body: { data?: { app_id?: string; application?: string; is_valid?: boolean } };
  try {
    body = await graph.get('debug_token', { input_token: appToken }, appToken);
  } catch (error) {
    if (error instanceof GraphError && error.transient) throw error;
    return {
      ok: false,
      reason:
        'Meta did not accept this App ID and App secret together. Copy both again from your ' +
        "app's settings in the Meta developer dashboard: the secret is shown only after you " +
        'ask to see it, and a reset secret replaces the old one.',
    };
  }
  const data = body.data ?? {};
  if (data.is_valid !== true || data.app_id !== app.appId) {
    return {
      ok: false,
      reason:
        'Meta answered, but not for this App ID: check that the App ID and the App secret are ' +
        'from the same app.',
    };
  }
  return { ok: true, appName: typeof data.application === 'string' ? data.application : null };
}

/**
 * The Instagram professional account, read with the Facebook user token: `GET /<IG_USER_ID>`
 * with `fields`, "Facebook User access token, with `instagram_basic` and
 * `pages_read_engagement`" for the Instagram API with Facebook Login
 * (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user).
 */
export async function readInstagramAccount(
  graph: GraphClient,
  igUserId: string,
  userToken: string,
): Promise<{ id: string; username: string | null }> {
  const body = await graph.get<{ id?: string; username?: string }>(
    igUserId,
    { fields: 'id,username' },
    userToken,
  );
  return { id: body.id ?? igUserId, username: body.username ?? null };
}

/**
 * How many posts Meta lets this account publish through the API, and how many it did:
 * `GET /<IG_USER_ID>/content_publishing_limit?fields=config,quota_usage` with the user's token;
 * `config` holds `quota_total` and `quota_duration` (seconds)
 * (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit).
 * Read-only: it is how the tool learns the account's real cap, since Meta's publishing page
 * says both 100 and 50 posts a day.
 */
export async function readPublishingLimit(
  graph: GraphClient,
  igUserId: string,
  userToken: string,
): Promise<{ total: number | null; durationSeconds: number | null; used: number | null }> {
  const body = await graph.get<{
    data?: {
      quota_usage?: number;
      config?: { quota_total?: number; quota_duration?: number };
    }[];
  }>(`${igUserId}/content_publishing_limit`, { fields: 'config,quota_usage' }, userToken);
  const row = body.data?.[0] ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    total: num(row.config?.quota_total),
    durationSeconds: num(row.config?.quota_duration),
    used: num(row.quota_usage),
  };
}
