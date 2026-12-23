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
 * Platforms whose API mode is implemented. Instagram and the Facebook Page share one Meta
 * connection (one Page access token, the Page's linked Instagram professional account).
 */
export const API_PLATFORMS = ['instagram', 'facebook'] as const satisfies readonly Platform[];
export const hasApiMode = (platform: Platform): platform is (typeof API_PLATFORMS)[number] =>
  (API_PLATFORMS as readonly Platform[]).includes(platform);

/** Who issues the credential a platform publishes with. */
export const credentialProviderSchema = z.enum(['meta']);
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
      account: connectedAccountSchema,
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
    })
    .nullable(),
});
export type Connection = z.infer<typeof connectionSchema>;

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
  }),
  connections: z.array(connectionSchema),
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
