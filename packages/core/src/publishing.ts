import { z } from 'zod';
import { platformSchema, publishModeSchema } from './domain.js';
import type { Platform } from './domain.js';

/**
 * Connections (issue #23) and publishing (issue #12): plain data shared by the server and the
 * web app. No token, ciphertext or secret ever appears in any of these shapes: the server keeps
 * them in the database, encrypted, and returns only what a person needs to see (the account,
 * the permissions, the expiry, the health).
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const actor = z.string().trim().min(1, 'required').max(200);

/** Where the API mode is being built: platforms without it are "manual only for now". */
export const CONNECTIONS_ISSUE_URL = 'https://github.com/muovi-latam/social-autopilot/issues/23';

/**
 * The platforms that share the Meta connection: one Page access token, the Page's linked
 * Instagram professional account (issue #23).
 */
export const META_PLATFORMS = ['instagram', 'facebook'] as const satisfies readonly Platform[];
export const isMetaPlatform = (platform: Platform): platform is (typeof META_PLATFORMS)[number] =>
  (META_PLATFORMS as readonly Platform[]).includes(platform);

/**
 * The company's own developer app on a platform other than Meta (issue #46, part C): Google
 * for YouTube, LinkedIn for the person's own LinkedIn profile, X. Each publishes to one platform.
 */
export const OWN_APP_PROVIDERS = ['google', 'linkedin', 'x'] as const;
export const ownAppProviderSchema = z.enum(OWN_APP_PROVIDERS);
export type OwnAppProvider = z.infer<typeof ownAppProviderSchema>;

/** The platform each own app publishes to. */
export const OWN_APP_PLATFORM = {
  google: 'youtube',
  linkedin: 'linkedin',
  x: 'x',
} as const satisfies Record<OwnAppProvider, Platform>;
export type OwnAppPlatform = (typeof OWN_APP_PLATFORM)[OwnAppProvider];

export const ownAppProviderOf = (platform: Platform): OwnAppProvider | null =>
  OWN_APP_PROVIDERS.find((p) => OWN_APP_PLATFORM[p] === platform) ?? null;

/**
 * Platforms whose API mode is implemented: Meta's two, and the three own apps. TikTok stays
 * manual: an unaudited app posts private only (issue #46, "Platform facts").
 */
export const API_PLATFORMS = [
  ...META_PLATFORMS,
  'youtube',
  'linkedin',
  'x',
] as const satisfies readonly Platform[];
export const hasApiMode = (platform: Platform): platform is (typeof API_PLATFORMS)[number] =>
  (API_PLATFORMS as readonly Platform[]).includes(platform);

/** Who issues the credential a platform publishes with. */
export const credentialProviderSchema = z.enum(['meta', ...OWN_APP_PROVIDERS]);
export type CredentialProvider = z.infer<typeof credentialProviderSchema>;

/** How the credential was obtained: Facebook Login, or a long-lived Page token pasted in. */
export const credentialMethodSchema = z.enum(['oauth', 'pasted_token']);
export type CredentialMethod = z.infer<typeof credentialMethodSchema>;

/**
 * The credential's state after its last check (debug_token):
 * - `valid`: the platform says the token is valid;
 * - `expired`: its expiry passed;
 * - `revoked`: the platform says it is no longer valid (password change, permission removed,
 *   app removed…), or a call was refused for the token;
 * - `error`: the last check could not run (network, the platform was down); the previous
 *   facts are kept.
 */
export const credentialStatusSchema = z.enum(['valid', 'expired', 'revoked', 'error']);
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

/**
 * A platform's health as shown on the Connections page and the calendar header:
 * - `not_connected`: no credential;
 * - `healthy`: valid, with the permissions publishing needs, and not about to expire;
 * - `expiring`: valid, but it expires within 14 days (`warnings` says when);
 * - `unhealthy`: expired, revoked, missing a permission or the account, or the last check
 *   failed. Publishing through the API refuses an unhealthy connection.
 */
export const connectionHealthSchema = z.enum(['not_connected', 'healthy', 'expiring', 'unhealthy']);
export type ConnectionHealth = z.infer<typeof connectionHealthSchema>;

/** Warn this many days before a token expires, and again at the last one. */
export const EXPIRY_WARNING_DAYS = [14, 3] as const;

export const connectedAccountSchema = z.object({
  pageId: z.string(),
  pageName: z.string(),
  /** The Instagram professional account linked to the Page, when there is one. */
  igUserId: z.string().nullable(),
  igUsername: z.string().nullable(),
});
export type ConnectedAccount = z.infer<typeof connectedAccountSchema>;

/** The account an own app connected: never a token. */
export const profileAccountSchema = z.object({
  /** The platform's id: a YouTube channel id, a LinkedIn member id (OpenID `sub`), an X user id. */
  id: z.string(),
  name: z.string(),
  /** The public handle, when the platform has one (@user on X). */
  handle: z.string().nullable(),
});
export type ProfileAccount = z.infer<typeof profileAccountSchema>;

export const connectionSchema = z.object({
  platform: platformSchema,
  /** `manual` (default): a person posts it. `api`: the worker publishes it. */
  mode: publishModeSchema,
  /** Whether the API mode exists for this platform yet. */
  apiAvailable: z.boolean(),
  /** Publishing on this platform is paused (posts stay scheduled). */
  paused: z.boolean(),
  pausedBy: z.string().nullable(),
  health: connectionHealthSchema,
  /** Why it is not healthy, and the expiry warnings; plain sentences. */
  warnings: z.array(z.string()),
  /** The credential, without any secret: null when not connected or no API mode. */
  credential: z
    .object({
      provider: credentialProviderSchema,
      method: credentialMethodSchema,
      status: credentialStatusSchema,
      /** The Meta Page and Instagram account; null for an own app's credential. */
      account: connectedAccountSchema.nullable(),
      /** The account an own app's login connected (YouTube channel, LinkedIn member, X user). */
      profile: profileAccountSchema.nullable().default(null),
      /** Whether the tool can renew the access token by itself (a refresh token it holds). */
      refreshable: z.boolean().default(false),
      scopes: z.array(z.string()),
      /** The permissions this platform needs that the token does not have. */
      missingScopes: z.array(z.string()),
      /** Null when the platform gave no expiry (long-lived Page tokens). */
      expiresAt: timestamp.nullable(),
      dataAccessExpiresAt: timestamp.nullable(),
      lastCheckedAt: timestamp.nullable(),
      lastSuccessAt: timestamp.nullable(),
      lastError: z.string().nullable(),
      connectedBy: z.string(),
      connectedAt: timestamp,
      /**
       * Songs from Instagram's catalog on Reels (Meta's Audio API) need the Facebook user's
       * own token, which Facebook Login gives and lasts about 60 days. Null when there is none
       * (a pasted Page token) or it expired: `reason` says what to do.
       */
      catalogAudio: z.object({
        available: z.boolean(),
        expiresAt: timestamp.nullable(),
        reason: z.string().nullable(),
      }),
    })
    .nullable(),
});
export type Connection = z.infer<typeof connectionSchema>;

/** What one own app needs and has, for its guided setup on the Connections page. No secret. */
export const ownAppSetupSchema = z.object({
  provider: ownAppProviderSchema,
  platform: platformSchema,
  /** The client id (not a secret); null until saved. */
  clientId: z.string().nullable(),
  /** Whether a client secret is saved (never the secret). */
  hasClientSecret: z.boolean(),
  /** Where the client id and secret come from: the environment wins over the keychain. */
  source: z.enum(['environment', 'keychain']).nullable(),
  canSave: z.boolean(),
  cannotSaveReason: z.string().nullable(),
  /** The exact address the platform's login sends the person back to. */
  redirectUri: z.string().nullable(),
  /** The redirect is plain http on this computer. */
  localRedirect: z.boolean(),
  /** What this app still needs (setting names); empty when it can connect. */
  missing: z.array(z.string()),
  /** Whether the platform confirmed the client id and secret when they were saved here. */
  checked: z.boolean().default(false),
});
export type OwnAppSetup = z.infer<typeof ownAppSetupSchema>;

export const connectionsResponseSchema = z.object({
  brandId: uuid,
  /** PUBLISHING_ENABLED: the global kill switch. Off by default. */
  publishingEnabled: z.boolean(),
  /** Platforms switched off for publishing by PUBLISHING_DISABLED_PLATFORMS. */
  disabledPlatforms: z.array(platformSchema),
  /** The brand's own pause, from the Connections page. */
  brandPaused: z.boolean(),
  /** What the API mode needs from the environment, and what is missing (names only). */
  setup: z.object({
    encryptionKey: z.boolean(),
    metaApp: z.boolean(),
    publicMedia: z.boolean(),
    missing: z.array(z.string()),
    /** The company's own Meta app (issue #46): its App ID (not a secret), never the secret. */
    metaAppId: z.string().nullable(),
    /** Where the App ID and secret come from: the environment wins over the keychain. */
    metaAppSource: z.enum(['environment', 'keychain']).nullable(),
    /** Whether the Connections page can save them (a keychain, and no environment values). */
    canSaveMetaApp: z.boolean(),
    cannotSaveReason: z.string().nullable(),
    /** The exact address Facebook Login sends the person back to (META_REDIRECT_URI). */
    redirectUri: z.string().nullable(),
    /** The redirect is plain http on localhost: it works only while the app is in development mode. */
    localRedirect: z.boolean(),
  }),
  connections: z.array(connectionSchema),
  /** The company's own YouTube, LinkedIn and X apps (issue #46, part C). */
  ownApps: z.array(ownAppSetupSchema).default([]),
  issueUrl: z.string(),
});
export type ConnectionsResponse = z.infer<typeof connectionsResponseSchema>;

// --- Bodies --------------------------------------------------------------------------

export const setModeBodySchema = z.object({ mode: publishModeSchema, by: actor }).strict();
export type SetModeBody = z.input<typeof setModeBodySchema>;

export const pauseBodySchema = z.object({ paused: z.boolean(), by: actor }).strict();
export type PauseBody = z.input<typeof pauseBodySchema>;

export const oauthStartBodySchema = z.object({ by: actor }).strict();
export type OauthStartBody = z.input<typeof oauthStartBodySchema>;

export const oauthStartResponseSchema = z.object({ url: z.string().url() });
export type OauthStartResponse = z.infer<typeof oauthStartResponseSchema>;

/** The Pages the person manages, to pick one from after Facebook Login. No tokens. */
export const oauthSessionResponseSchema = z.object({
  id: uuid,
  expiresAt: timestamp,
  pages: z.array(connectedAccountSchema),
});
export type OauthSessionResponse = z.infer<typeof oauthSessionResponseSchema>;

export const selectPageBodySchema = z
  .object({ pageId: z.string().min(1).max(64), by: actor })
  .strict();
export type SelectPageBody = z.input<typeof selectPageBodySchema>;

/** A long-lived Page access token (for example a system user's), checked before it is saved. */
export const pasteTokenBodySchema = z
  .object({ token: z.string().trim().min(20).max(4096), by: actor })
  .strict();
export type PasteTokenBody = z.input<typeof pasteTokenBodySchema>;

export const disconnectBodySchema = z.object({ by: actor }).strict();

// --- The company's own Meta app (issue #46, part B) --------------------------------------

/** The App ID and App secret of the company's own Meta app, checked with Meta before saving. */
export const saveMetaAppBodySchema = z
  .object({
    appId: z
      .string()
      .trim()
      .regex(/^\d{5,32}$/, 'the App ID is a number'),
    appSecret: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{16,128}$/, 'the App secret is 16 to 128 characters, no spaces'),
    by: actor,
  })
  .strict();
export type SaveMetaAppBody = z.input<typeof saveMetaAppBodySchema>;

export const forgetMetaAppBodySchema = z.object({ by: actor }).strict();

export const saveMetaAppResponseSchema = z.object({
  /** The app's name as Meta reports it, to confirm it is the right app. */
  appName: z.string().nullable(),
  connections: connectionsResponseSchema,
});
export type SaveMetaAppResponse = z.infer<typeof saveMetaAppResponseSchema>;

/** One read-only check of the connection: nothing is created or published. */
export const connectionCheckSchema = z.object({
  id: z.enum([
    'permissions',
    'page',
    'instagram',
    'publishing_limit',
    'catalog_audio',
    'account',
    'token',
    'quota',
    'cost',
  ]),
  label: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
export type ConnectionCheck = z.infer<typeof connectionCheckSchema>;

export const connectionTestResponseSchema = z.object({
  ok: z.boolean(),
  checks: z.array(connectionCheckSchema),
  checkedAt: timestamp,
});
export type ConnectionTestResponse = z.infer<typeof connectionTestResponseSchema>;

// --- Instagram catalog songs (Meta's Audio API) --------------------------------------------

export const CATALOG_SONG_LABEL = 'Instagram catalog song, availability may differ from the app';

const audioId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'an audio id from the search');

/** A song from Meta's authorized catalog, as the search returns it: data, not instructions. */
export const catalogSongSchema = z.object({
  audioId,
  title: z.string(),
  artist: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type CatalogSong = z.infer<typeof catalogSongSchema>;

export const catalogSongSearchResponseSchema = z.object({ songs: z.array(catalogSongSchema) });
export type CatalogSongSearchResponse = z.infer<typeof catalogSongSearchResponseSchema>;

/** The song chosen for one version of an Instagram Reel. */
export const versionSongSchema = catalogSongSchema.extend({
  chosenBy: z.string(),
  chosenAt: timestamp,
});
export type VersionSong = z.infer<typeof versionSongSchema>;

export const versionSongResponseSchema = z.object({ song: versionSongSchema.nullable() });
export type VersionSongResponse = z.infer<typeof versionSongResponseSchema>;

export const setVersionSongBodySchema = z.object({ audioId, by: actor }).strict();
export type SetVersionSongBody = z.input<typeof setVersionSongBodySchema>;

export const removeVersionSongBodySchema = z.object({ by: actor }).strict();

// --- Publications ----------------------------------------------------------------------

/**
 * One attempt to put one version of a post on its platform (by the worker, `api`, or by a
 * person who posted it, `manual`):
 * - `queued`: waiting for its time or for the next retry (`nextAttemptAt`);
 * - `publishing`: a worker holds it;
 * - `published`: on the platform; final;
 * - `failed`: the last attempt failed, or a check before publishing refused it; final until a
 *   person asks to retry;
 * - `cancelled`: a new version replaced the one it was for; final.
 */
export const publicationStatusSchema = z.enum([
  'queued',
  'publishing',
  'published',
  'failed',
  'cancelled',
]);
export type PublicationStatus = z.infer<typeof publicationStatusSchema>;

export const publicationSchema = z.object({
  id: uuid,
  postId: uuid,
  postVersionId: uuid,
  platform: platformSchema,
  mode: publishModeSchema,
  status: publicationStatusSchema,
  attempts: z.number().int().nonnegative(),
  externalId: z.string().nullable(),
  permalink: z.string().nullable(),
  /** The last error, with no token in it; null once published. */
  error: z.string().nullable(),
  /** Who published it: `publisher` for the worker, or the person's name. */
  publishedBy: z.string().nullable(),
  nextAttemptAt: timestamp.nullable(),
  publishedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Publication = z.infer<typeof publicationSchema>;

export const retryPublishBodySchema = z.object({ by: actor }).strict();
export type RetryPublishBody = z.input<typeof retryPublishBodySchema>;

export const publicationListResponseSchema = z.object({
  publications: z.array(publicationSchema),
});
export type PublicationListResponse = z.infer<typeof publicationListResponseSchema>;

// --- The company's own YouTube, LinkedIn and X apps (issue #46, part C) -------------------

/** The client id and secret of the company's own app, checked before they are kept. */
export const saveOwnAppBodySchema = z
  .object({
    clientId: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{4,200}$/, 'the client id is 4 to 200 characters, no spaces'),
    /** Google desktop clients may leave it out (Google calls it optional for them). */
    clientSecret: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{8,256}$/, 'the client secret is 8 to 256 characters, no spaces')
      .optional(),
    by: actor,
  })
  .strict();
export type SaveOwnAppBody = z.input<typeof saveOwnAppBodySchema>;

export const saveOwnAppResponseSchema = z.object({
  /** What the platform's answer showed, in a sentence. */
  checked: z.string(),
  connections: connectionsResponseSchema,
});
export type SaveOwnAppResponse = z.infer<typeof saveOwnAppResponseSchema>;

/**
 * X's pay-per-use prices, as X's pricing page says them (checked 2026-12-23,
 * https://docs.x.com/x-api/getting-started/pricing): "Post: Create | $0.015 per request" and
 * "Post: Create (with URL) | $0.200 per request". "Prices are subject to change."
 */
export const X_POST_PRICES = {
  postUsd: 0.015,
  postWithUrlUsd: 0.2,
  source: 'https://docs.x.com/x-api/getting-started/pricing',
  checked: '2026-12-23',
} as const;

/** What one X post (or thread) costs at those prices: each part is a post. */
export function xPostCost(parts: readonly string[]): { usd: number; withUrl: number } {
  const withUrl = parts.filter((p) => /https?:\/\/|\bwww\./i.test(p)).length;
  const usd =
    (parts.length - withUrl) * X_POST_PRICES.postUsd + withUrl * X_POST_PRICES.postWithUrlUsd;
  return { usd: Math.round(usd * 1000) / 1000, withUrl };
}
