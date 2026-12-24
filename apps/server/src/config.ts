import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { costStepSchema, platformSchema } from '@social-autopilot/core';
import type { CostStep } from '@social-autopilot/core';

/** `true`/`false` (also `1`/`0`, `yes`/`no`), any case. `z.coerce.boolean` would read "false" as true. */
const booleanFlag = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(['true', 'false', '1', '0', 'yes', 'no']))
  .transform((value) => value === 'true' || value === '1' || value === 'yes');

/** A comma-separated list of steps, e.g. `plan,draft`. Empty means none. */
const stepList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((step) => step.trim())
      .filter(Boolean),
  )
  .pipe(z.array(costStepSchema))
  .transform((steps) => [...new Set(steps)]);

/** An IANA time zone name such as `America/Argentina/Buenos_Aires`, or `UTC`. */
const timeZone = z
  .string()
  .trim()
  .min(1)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'not a known IANA time zone');

/** A comma-separated list of platforms, e.g. `instagram,facebook`. Empty means none. */
const platformList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
  )
  .pipe(z.array(platformSchema))
  .transform((platforms) => [...new Set(platforms)]);

/** 32 bytes, base64 (standard or URL-safe). The message never shows the value. */
const encryptionKey = z
  .string()
  .trim()
  .refine((value) => {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;
    return Buffer.from(value, 'base64').length === 32;
  }, 'must be 32 random bytes in base64 (openssl rand -base64 32)');

/** The Graph API version calls are pinned to, unless META_GRAPH_VERSION says otherwise. */
export const DEFAULT_GRAPH_VERSION = 'v27.0';

/** An optional setting; an empty value (as docker-compose passes an unset one) means unset. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

export const envSchema = z.object({
  /**
   * A Postgres server (Docker, a managed database). Without it, `social-autopilot start` keeps
   * the database in an embedded Postgres in DATA_DIR; the separate server and worker processes
   * (Docker) require it.
   */
  DATABASE_URL: optional(z.string().min(1)),
  /**
   * The local app's data folder (`social-autopilot start` without DATABASE_URL): the embedded
   * database and, unless MEDIA_DIR is set, the media library. Defaults to the user data folder
   * of the system (see dataDir.ts).
   */
  DATA_DIR: optional(z.string().trim().min(1)),
  /**
   * The local app (`social-autopilot start`, `social-autopilot keys`) reads the keys the
   * environment does not set from the system keychain, and keeps its generated secrets there.
   * `false` turns that off: the environment (and .env) only. Docker never uses the keychain.
   */
  USE_KEYCHAIN: booleanFlag.default(true),
  /** The keychain service the local app's entries are stored under; one per installation. */
  KEYCHAIN_SERVICE: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,100}$/, 'letters, digits, dots, dashes and underscores')
    .default('social-autopilot'),
  /**
   * `social-autopilot mcp` with the embedded database: `on-demand` starts the local app (the
   * dashboard and its worker) in the MCP server's own process when a tool sends a person there
   * and no app is running, so approval links work without a terminal; `off` never starts it.
   */
  MCP_DASHBOARD: z.enum(['on-demand', 'off']).default('on-demand'),
  PORT: z.coerce.number().int().positive().default(3000),
  /**
   * The API has no authentication yet (TODO(auth)): it listens on localhost only unless HOST
   * says otherwise. Docker sets HOST=0.0.0.0 inside the container and publishes the port on
   * 127.0.0.1 of the host.
   */
  HOST: z.string().default('127.0.0.1'),
  /** `production` turns off the development fallbacks to the example config files. */
  NODE_ENV: z.string().default('development'),
  /** When the weekly planner runs (cron, in PLAN_TIMEZONE); it plans next week. Thursday 09:00. */
  WEEKLY_PLAN_CRON: z.string().default('0 9 * * 4'),
  /**
   * How often the worker drafts newly approved topics (cron, in PLAN_TIMEZONE). Every minute by
   * default; a topic is tried once, then only when a person asks again.
   */
  DRAFT_SWEEP_CRON: z.string().default('* * * * *'),
  /**
   * How often the worker renders queued post versions and polls video generation jobs (cron, in
   * PLAN_TIMEZONE). Every minute by default.
   */
  RENDER_SWEEP_CRON: z.string().default('* * * * *'),
  /**
   * How often the worker asks the `check` step's model to score new draft versions (cron, in
   * PLAN_TIMEZONE; issue #10). Every minute by default; each version is scored once. Without a
   * `check` model the versions get an info note and no call is made.
   */
  REVIEW_SWEEP_CRON: z.string().default('* * * * *'),
  /**
   * How often the worker looks for posts to be posted by hand whose time came, to send their
   * reminder webhook (cron, in PLAN_TIMEZONE). Only used when MANUAL_REMINDER_WEBHOOK_URL is set.
   */
  MANUAL_REMINDER_CRON: z.string().default('* * * * *'),
  /**
   * Optional: where the reminder of a post to be posted by hand is POSTed when its time comes.
   * The body has only the post id, platform, time and an app link, signed with
   * MANUAL_REMINDER_WEBHOOK_SECRET (required with it).
   */
  MANUAL_REMINDER_WEBHOOK_URL: optional(
    z
      .string()
      .trim()
      .url()
      .refine((u) => /^https?:\/\//.test(u), 'must be an http(s) address'),
  ),
  /** The HMAC-SHA256 key of the reminder webhook's signature; at least 32 characters. */
  MANUAL_REMINDER_WEBHOOK_SECRET: optional(z.string().min(32, 'at least 32 characters')),
  /** The web app's address, for the links in reminders. */
  APP_URL: z.string().trim().url().default('http://localhost:8080'),
  /**
   * The voice id or name the `voice` step reads video scripts with (the provider's own id, e.g.
   * an ElevenLabs voice id). Without it, videos get captions only.
   */
  RENDER_VOICE_ID: optional(z.string().trim().min(1).max(200)),
  /**
   * Time zone of WEEKLY_PLAN_CRON and of the sources schedule, and the brand's time zone in the
   * calendar (days, schedule times). Weeks still start Monday 00:00 UTC.
   */
  PLAN_TIMEZONE: timeZone.default('UTC'),
  /** Which model serves each step (see models.example.yaml). Relative to the repository root. */
  MODELS_CONFIG: z.string().trim().min(1).default('models.yaml'),
  /** The brand kit folder (voice.md, rules.yaml, audiences.yaml, templates/). */
  BRAND_KIT_DIR: z.string().trim().min(1).optional(),
  /** Display name of the brand; defaults to the brand kit folder name. */
  BRAND_NAME: optional(z.string().trim().min(1)),
  /** Source plugins per brand and their schedule (see sources.example.yaml). */
  SOURCES_CONFIG: z.string().trim().min(1).default('sources.yaml'),
  /** Weekly cap, in US dollars, on AI and paid data calls, per brand. */
  WEEKLY_BUDGET_USD: z.coerce.number().nonnegative().default(5),
  /** Kill switch: `false` refuses every AI and paid data call. Editing and publishing keep working. */
  AI_ENABLED: booleanFlag.default(true),
  /** Per-step kill switches: the steps listed are refused, e.g. `plan,draft`. */
  AI_DISABLED_STEPS: stepList.default([]),
  /** Where the media library keeps its files: `local` (MEDIA_DIR) or `s3` (S3_*). */
  MEDIA_STORE: z.enum(['local', 's3']).default('local'),
  /** The library's folder for `MEDIA_STORE=local`; relative to the repository root. */
  MEDIA_DIR: z.string().trim().min(1).default('data/media'),
  /** Upload caps, in megabytes. */
  MEDIA_MAX_IMAGE_MB: z.coerce.number().positive().max(500).default(25),
  MEDIA_MAX_VIDEO_MB: z.coerce.number().positive().max(2000).default(200),
  /** A library item used by a post is not picked again by the drafter for this many days. */
  MEDIA_REUSE_DAYS: z.coerce.number().int().min(0).max(365).default(21),
  /**
   * S3-compatible storage (`MEDIA_STORE=s3`). The keys are read from S3_ACCESS_KEY_ID and
   * S3_SECRET_ACCESS_KEY (and S3_SESSION_TOKEN for temporary ones), never from a file.
   */
  S3_ENDPOINT: optional(z.string().trim().url()),
  S3_BUCKET: optional(z.string().trim().min(1)),
  S3_REGION: z.string().trim().min(1).default('us-east-1'),
  /** `true` (default): endpoint/bucket/key, as MinIO and R2 expect. `false`: bucket.endpoint/key. */
  S3_PATH_STYLE: booleanFlag.default(true),
  /** Prepended to every object key, e.g. `social-autopilot/`. */
  S3_PREFIX: optional(z.string().trim()),

  // --- Connections and publishing (issues #23 and #12) ---------------------------------
  /**
   * The global kill switch for publishing through platform APIs. Off by default: nothing is
   * published until the owner turns it on. Scheduled posts stay scheduled while it is off.
   */
  PUBLISHING_ENABLED: booleanFlag.default(false),
  /** Platforms whose API publishing is switched off, e.g. `instagram`; their posts wait. */
  PUBLISHING_DISABLED_PLATFORMS: platformList.default([]),
  /** How often the worker publishes due posts (cron, in PLAN_TIMEZONE). Every minute. */
  PUBLISH_SWEEP_CRON: z.string().default('* * * * *'),
  /** Attempts per publication before it is marked failed (transient errors only retry). */
  PUBLISH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  /** First retry after this many seconds; each next one waits four times longer (max 6 h). */
  PUBLISH_RETRY_BASE_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  /** When the worker checks every connection's token (debug_token): daily at 07:00. */
  TOKEN_HEALTH_CRON: z.string().default('0 7 * * *'),
  /**
   * The key platform tokens are encrypted with (AES-256-GCM): 32 random bytes, base64, e.g.
   * `openssl rand -base64 32`. Without it the API mode cannot be turned on.
   */
  TOKEN_ENCRYPTION_KEY: optional(encryptionKey),
  /** Former keys, comma-separated, still read during a rotation (`npm run tokens:rotate`). */
  TOKEN_ENCRYPTION_OLD_KEYS: optional(
    z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean),
      )
      .pipe(z.array(encryptionKey)),
  ),
  /** The Meta app (developers.facebook.com) used for Facebook Login and the Graph API. */
  META_APP_ID: optional(
    z
      .string()
      .trim()
      .regex(/^\d{5,32}$/, 'a numeric app id'),
  ),
  META_APP_SECRET: optional(z.string().trim().min(16).max(128)),
  /**
   * Where Facebook sends the person back after login: this API's
   * `/connections/meta/callback`, on the same origin as the web app (e.g.
   * `https://social.example.com/api/connections/meta/callback`). It must be listed in the app's
   * Valid OAuth Redirect URIs.
   */
  META_REDIRECT_URI: optional(z.string().trim().url()),
  /** The Graph API version every call is pinned to. */
  META_GRAPH_VERSION: z
    .string()
    .trim()
    .regex(/^v\d+\.\d+$/, 'like v27.0')
    .default(DEFAULT_GRAPH_VERSION),
  /**
   * The address platforms fetch media from: this API as seen from the internet (e.g.
   * `https://social.example.com/api`). Meta downloads every picture and video from a URL, so
   * API publishing needs the server reachable from the internet; otherwise post by hand.
   */
  PUBLIC_BASE_URL: optional(z.string().trim().url()),
  /** The HMAC key that signs those media URLs: at least 32 characters, random. */
  MEDIA_URL_SECRET: optional(z.string().min(32).max(512)),
  /**
   * The company's own apps on YouTube, LinkedIn and X (issue #46, part C). Each is optional;
   * the Connections page saves the client id and secret into the keychain when these are not
   * set. The environment always wins. The redirect address defaults, on the local app, to this
   * computer's address (local.ts); elsewhere it must be set to this API's
   * `/connections/apps/<provider>/callback` and registered with the platform.
   */
  GOOGLE_CLIENT_ID: optional(z.string().trim().min(4).max(200)),
  /** Google calls the secret of a desktop client optional; a web client needs it. */
  GOOGLE_CLIENT_SECRET: optional(z.string().trim().min(8).max(256)),
  GOOGLE_REDIRECT_URI: optional(z.string().trim().url()),
  LINKEDIN_CLIENT_ID: optional(z.string().trim().min(4).max(200)),
  LINKEDIN_CLIENT_SECRET: optional(z.string().trim().min(8).max(256)),
  LINKEDIN_REDIRECT_URI: optional(z.string().trim().url()),
  /**
   * The LinkedIn-Version header of every LinkedIn REST call (YYYYMM). LinkedIn supports a
   * version "for a minimum of one year" (https://learn.microsoft.com/en-us/linkedin/marketing/versioning);
   * 202611 was the latest on 2026-12-23.
   */
  LINKEDIN_API_VERSION: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'like 202611')
    .default('202611'),
  X_CLIENT_ID: optional(z.string().trim().min(4).max(200)),
  X_CLIENT_SECRET: optional(z.string().trim().min(8).max(256)),
  X_REDIRECT_URI: optional(z.string().trim().url()),
  /**
   * The privacy status of videos published to YouTube: `public` (YouTube's own default when
   * none is sent), `unlisted` or `private`
   * (https://developers.google.com/youtube/v3/docs/videos#status.privacyStatus).
   */
  YOUTUBE_PRIVACY_STATUS: z.enum(['public', 'unlisted', 'private']).default('public'),
  /**
   * Whether the brand's YouTube videos are made for kids (`status.selfDeclaredMadeForKids`).
   * Unset: the field is not sent and YouTube asks in YouTube Studio as it does for any upload.
   */
  YOUTUBE_MADE_FOR_KIDS: optional(booleanFlag),
  /** How long a signed media URL works, in seconds. */
  PUBLIC_MEDIA_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
});

export type Config = z.infer<typeof envSchema>;

/** The reminder webhook's settings, or null when it is off; a URL without a secret is refused. */
export function reminderWebhookFrom(config: Config): { url: string; secret: string } | null {
  if (!config.MANUAL_REMINDER_WEBHOOK_URL) return null;
  if (!config.MANUAL_REMINDER_WEBHOOK_SECRET) {
    throw new Error(
      'MANUAL_REMINDER_WEBHOOK_URL is set without MANUAL_REMINDER_WEBHOOK_SECRET: reminders are signed',
    );
  }
  return { url: config.MANUAL_REMINDER_WEBHOOK_URL, secret: config.MANUAL_REMINDER_WEBHOOK_SECRET };
}

/**
 * DATABASE_URL, for a process that cannot use the embedded database: the API server and the
 * worker run as separate processes only against a Postgres server, and the embedded database
 * has one session, so it needs both in one process (`social-autopilot start`).
 */
export function requireDatabaseUrl(config: Pick<Config, 'DATABASE_URL'>, what: string): string {
  if (config.DATABASE_URL) return config.DATABASE_URL;
  throw new Error(
    `DATABASE_URL is required to run ${what} on its own. To run on this computer without a ` +
      'database server, use `social-autopilot start` (the API and the worker in one process).',
  );
}

/** The part of the configuration the budget checks read. */
export interface BudgetPolicy {
  weeklyCapUsd: number;
  aiEnabled: boolean;
  disabledSteps: CostStep[];
}

export function budgetPolicyFrom(config: Config): BudgetPolicy {
  return {
    weeklyCapUsd: config.WEEKLY_BUDGET_USD,
    aiEnabled: config.AI_ENABLED,
    disabledSteps: config.AI_DISABLED_STEPS,
  };
}

/** The repository root (in Docker, /app): src/ and dist/ sit at the same depth. */
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');

export const isDevelopment = (config: Pick<Config, 'NODE_ENV'>) => config.NODE_ENV !== 'production';

/** Resolves a configured path: absolute as is, relative from the repository root. */
export const resolveConfigPath = (path: string) =>
  isAbsolute(path) ? path : resolve(REPO_ROOT, path);

export interface ResolvedFile {
  path: string;
  /** Set when the configured file was missing and the example was used instead. */
  warning?: string;
}

/**
 * Resolves a config file that has a committed example. In development a missing file falls back
 * to the example, with a warning; in production it does not (null), so a deployment never runs
 * on example settings by accident.
 */
export function resolveWithExample(
  config: Pick<Config, 'NODE_ENV'>,
  configured: string,
  example: string,
  variable: string,
): ResolvedFile | null {
  const path = resolveConfigPath(configured);
  if (existsSync(path)) return { path };
  const examplePath = resolveConfigPath(example);
  if (isDevelopment(config) && existsSync(examplePath)) {
    return {
      path: examplePath,
      warning: `${variable}: ${path} not found; using ${example} (development only)`,
    };
  }
  return null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${problems}`);
  }
  reminderWebhookFrom(result.data);
  return result.data;
}
