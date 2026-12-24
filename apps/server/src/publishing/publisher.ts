import { sql } from 'kysely';
import type { Kysely, Selectable } from 'kysely';
import type { OwnAppPlatform, Platform, PostDetail } from '@social-autopilot/core';
import {
  OWN_APP_PLATFORM,
  OWN_APP_PROVIDERS,
  hasApiMode,
  isMetaPlatform,
  ownAppProviderOf,
} from '@social-autopilot/core';
import type { Database, PublicationsTable } from '../db/types.js';
import {
  PUBLISHER,
  StoreError,
  claimPublication,
  completePublication,
  currentRender,
  dropUserToken,
  failPublication,
  getBrandPause,
  getConnection,
  getPost,
  listDuePosts,
  markCredentialSuccess,
  requeuePublication,
  savePublicationProgress,
} from '../store/index.js';
import { getVersionSong } from '../store/versionSongs.js';
import type { AppHttp } from './apps/http.js';
import { createAppHttp } from './apps/http.js';
import type { AppProgress, OpenedFile, YouTubeOptions } from './apps/publish.js';
import { publishWithOwnApp } from './apps/publish.js';
import type { Connections } from './connections.js';
import type { GraphClient } from './meta/graph.js';
import { GraphError } from './meta/graph.js';
import type { MediaFile, PublishProgress } from './meta/publish.js';
import { publishToMeta } from './meta/publish.js';
import { describeError, redactValues } from './redact.js';
import type { SignedMediaConfig } from './signedMedia.js';
import { signedMediaUrl } from './signedMedia.js';

/**
 * The publishing worker (issue #12). Every PUBLISH_SWEEP_CRON tick, when PUBLISHING_ENABLED is
 * on and the API mode is set up, it publishes the brand's due posts that are in API mode:
 *
 * 1. Pick scheduled posts whose time has come, in API mode on a platform in API mode, with
 *    neither the brand nor the platform paused and the platform not switched off
 *    (PUBLISHING_DISABLED_PLATFORMS). Paused or switched-off posts are not touched: they stay
 *    scheduled. Manual posts are never touched.
 * 2. Claim the publication of the latest version (one per post, version and platform) with a
 *    lease, so two workers never publish the same post.
 * 3. Check again, right before any platform call: the switches (if one went off meanwhile the
 *    post is put back, still scheduled), the latest version is the claimed one and approved, no
 *    blocking check stands (`version_blocking_reasons`, migration 0007), the render is done with
 *    its files, and the connection is healthy. Any other refusal → failed, with the reason;
 *    nothing is published.
 * 4. Publish through the Graph API (meta/publish.ts), or the company's own YouTube, LinkedIn or
 *    X app (apps/publish.ts, issue #46 part C), saving each id as it is created.
 * 5. Published → the publication and the post are published, with the external id and the
 *    permalink. A transient error (rate limit, 5xx, network) → queued again with backoff, the
 *    post stays scheduled; a permission, token or policy error, or the last attempt → failed,
 *    with the error shown in the calendar and a "retry" action. A token error also marks the
 *    connection revoked.
 */

export interface PublisherDeps {
  db: Kysely<Database>;
  brandId: string;
  enabled: boolean;
  disabledPlatforms: readonly Platform[];
  /**
   * What the Meta API mode still needs from the environment; while any is missing, Instagram and
   * Facebook posts wait. The own YouTube, LinkedIn and X apps have their own needs (ownApps.ts).
   */
  setupMissing: string[];
  maxAttempts: number;
  retryBaseSeconds: number;
  connections: Connections;
  graph: GraphClient;
  media: SignedMediaConfig | null;
  /** The own apps' HTTP client (a fake one in tests). */
  http?: AppHttp;
  /** A rendered file's bytes: the own apps upload the file itself (no public URL needed). */
  readFile?: (fileId: string) => Promise<OpenedFile>;
  youtube?: YouTubeOptions;
  /** LinkedIn-Version (LINKEDIN_API_VERSION). */
  linkedinVersion?: string;
  leaseMs?: number;
  log?: (message: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface SweepResult {
  ran: boolean;
  reason: string | null;
  published: number;
  requeued: number;
  failed: number;
  released: number;
}

export interface Publisher {
  sweep(): Promise<SweepResult>;
}

const API_PLATFORM_COUNT = 2 + OWN_APP_PROVIDERS.length;

/** A worker holds a publication this long; video processing polls for up to 5 minutes. */
export const DEFAULT_PUBLISH_LEASE_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 6 * 3_600_000;

/** When the next attempt may run, after `attempts` attempts: base × 4^(attempts − 1), at most 6 h. */
export function backoffMs(attempts: number, baseSeconds: number): number {
  return Math.min(MAX_BACKOFF_MS, baseSeconds * 1000 * 4 ** Math.max(0, attempts - 1));
}

class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refused';
  }
}

/** A switch went off between picking and publishing: put the post back, still scheduled. */
class Held extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Held';
  }
}

export function createPublisher(deps: PublisherDeps): Publisher {
  const { db, brandId } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const leaseMs = deps.leaseMs ?? DEFAULT_PUBLISH_LEASE_MS;
  const http = deps.http ?? createAppHttp();
  const apps = deps.connections.apps;

  /** Platforms whose API mode cannot run on this server now, and why. */
  function blockedPlatforms(): Map<Platform, string> {
    const blocked = new Map<Platform, string>();
    if (deps.setupMissing.length > 0) {
      const reason = `the API mode is not set up: missing ${deps.setupMissing.join(', ')}`;
      blocked.set('instagram', reason);
      blocked.set('facebook', reason);
    }
    for (const provider of OWN_APP_PROVIDERS) {
      const gaps = apps.missing(provider);
      if (gaps.length > 0) {
        blocked.set(
          OWN_APP_PLATFORM[provider],
          `the ${provider} app is not set up: missing ${gaps.join(', ')}`,
        );
      }
    }
    return blocked;
  }

  async function switchesHold(platform: Platform): Promise<string | null> {
    if (!deps.enabled) return 'PUBLISHING_ENABLED is off';
    if (deps.disabledPlatforms.includes(platform)) return `${platform} is switched off`;
    const [brandPause, connection] = await Promise.all([
      getBrandPause(db, brandId),
      getConnection(db, brandId, platform),
    ]);
    if (brandPause.pausedAt) return 'publishing is paused for the brand';
    if (connection.pausedAt) return `${platform} is paused`;
    if (connection.mode !== 'api') return `${platform} is in manual mode`;
    return null;
  }

  /** Everything checked right before publishing; returns what to publish. */
  async function preflight(pub: Selectable<PublicationsTable>) {
    const held = await switchesHold(pub.platform);
    if (held) throw new Held(held);
    const post = await getPost(db, pub.post_id);
    if (!post) throw new Refused('the post no longer exists');
    if (post.publishMode !== 'api') throw new Held('the post is in manual mode');
    const latest = post.versions.at(-1);
    if (!latest || latest.id !== pub.post_version_id) {
      throw new Refused('a newer version was written; approve and schedule it again');
    }
    if (post.status !== 'scheduled') throw new Refused(`the post is ${post.status}, not scheduled`);
    if (!latest.approvals.some((a) => a.decision === 'approved')) {
      throw new Refused(`version ${latest.versionNumber} is not approved`);
    }
    const { rows } = await sql<{ reasons: string[] }>`
      select version_blocking_reasons(${latest.id}::uuid) as reasons
    `.execute(db);
    const reasons = rows[0]?.reasons ?? [];
    if (reasons.length > 0) throw new Refused(`blocking checks stand: ${reasons.join('; ')}`);
    const files = mediaFiles(post, latest.id);
    if (post.format !== 'text' && files.length === 0) {
      throw new Refused('the version has no finished render with files to publish');
    }
    if (!hasApiMode(post.platform)) throw new Refused(`${post.platform} has no API mode yet`);
    if (ownAppProviderOf(post.platform)) {
      const access = await apps.access(post.platform as OwnAppPlatform);
      if (!access.ok) throw new Refused(access.reason);
      if (!deps.readFile) throw new Held('this server cannot read rendered files for upload');
      return {
        kind: 'app' as const,
        readFile: deps.readFile,
        post,
        latest,
        files,
        access,
        platform: post.platform as OwnAppPlatform,
      };
    }
    if (!isMetaPlatform(post.platform)) throw new Refused(`${post.platform} has no API mode yet`);
    const credential = await deps.connections.credentialFor(post.platform);
    if (!credential.ok) throw new Refused(credential.reason);
    if (!deps.media) throw new Held('PUBLIC_BASE_URL and MEDIA_URL_SECRET are not set');
    // An Instagram catalog song chosen for this version goes out with it, or the post waits:
    // a Reel posted without the song the person picked would not be the approved post.
    const song = post.platform === 'instagram' ? await getVersionSong(db, latest.id) : null;
    if (song && !credential.userToken) {
      throw new Refused(
        `the catalog song "${song.title}" needs the Facebook login, which is missing or expired: connect again, or remove the song`,
      );
    }
    return {
      kind: 'meta' as const,
      post,
      latest,
      files,
      credential,
      song,
      media: deps.media,
      platform: post.platform,
    };
  }

  function mediaFiles(post: PostDetail, versionId: string): MediaFile[] {
    const render = currentRender(post.renders, versionId);
    return (render?.files ?? []).map((f) => ({ fileId: f.id, kind: f.kind }));
  }

  async function attempt(pub: Selectable<PublicationsTable>, result: SweepResult) {
    let token: string | null = null;
    let usedUserToken = false;
    let appCredentialId: string | null = null;
    try {
      const ready = await preflight(pub);
      if (ready.kind === 'app') {
        token = ready.access.token;
        appCredentialId = ready.access.credential.id;
        const content = ready.latest.content;
        const readFile = ready.readFile;
        const outcome = await publishWithOwnApp(http, {
          platform: ready.platform,
          format: ready.post.format,
          text: content.text,
          title: content.title ?? null,
          thread: content.thread ?? null,
          hashtags: content.hashtags ?? [],
          altTexts: (content.mediaPlan?.slots ?? []).map((s) => s.alt ?? null),
          files: ready.files,
          readFile,
          profile: ready.access.profile,
          token,
          youtube: deps.youtube ?? { privacyStatus: 'public', madeForKids: null },
          linkedinVersion: deps.linkedinVersion ?? '202611',
          progress: (pub.progress ?? {}) as AppProgress,
          saveProgress: (progress) => savePublicationProgress(db, pub.id, progress),
          sleep,
          now,
          log,
        });
        await completePublication(db, pub.id, {
          externalId: outcome.externalId,
          permalink: outcome.permalink,
          publishedBy: PUBLISHER,
          note: outcome.note,
        });
        await markCredentialSuccess(db, ready.access.credential.id);
        result.published++;
        log(
          `publisher: published post ${pub.post_id} on ${pub.platform} (${outcome.externalId ?? 'id unknown'})`,
        );
        return;
      }
      // With a catalog song the whole Reel is made with the user token, as the Audio API asks.
      usedUserToken = ready.song !== null && ready.credential.userToken !== null;
      token = usedUserToken ? ready.credential.userToken : ready.credential.token;
      const content = ready.latest.content;
      const outcome = await publishToMeta(deps.graph, {
        platform: ready.platform,
        format: ready.post.format,
        caption: content.text,
        title: content.title ?? null,
        altTexts: (content.mediaPlan?.slots ?? []).map((s) => s.alt ?? null),
        files: ready.files,
        account: ready.credential.credential.account,
        token: token ?? ready.credential.token,
        audio: ready.song ? { audioId: ready.song.audioId } : null,
        mediaUrl: (fileId, ext) =>
          signedMediaUrl(ready.media, { fileId, ext, postId: ready.post.id, now: now() }),
        progress: (pub.progress ?? {}) as PublishProgress,
        saveProgress: (progress) => savePublicationProgress(db, pub.id, progress),
        sleep,
        now,
      });
      await completePublication(db, pub.id, {
        externalId: outcome.externalId,
        permalink: outcome.permalink,
        publishedBy: PUBLISHER,
        note: outcome.note,
      });
      await markCredentialSuccess(db, ready.credential.credential.id);
      result.published++;
      log(
        `publisher: published post ${pub.post_id} on ${pub.platform} (${outcome.externalId ?? 'id unknown'})`,
      );
    } catch (error) {
      const message = redactValues(
        error instanceof Refused || error instanceof Held ? error.message : describeError(error),
        [token],
      );
      if (error instanceof Held) {
        await requeuePublication(db, pub.id, {
          error: null,
          nextAttemptAt: now(),
          refundAttempt: true,
        });
        result.released++;
        log(`publisher: post ${pub.post_id} left scheduled: ${message}`);
        return;
      }
      if (error instanceof StoreError && error.code === 'conflict') {
        // The publication was cancelled (a new version) while it ran.
        log(`publisher: post ${pub.post_id}: ${message}`);
        return;
      }
      const transient =
        !(error instanceof Refused) && (!(error instanceof GraphError) || error.transient);
      if (error instanceof GraphError && error.kind === 'token' && appCredentialId) {
        await apps.markRevoked(appCredentialId, message);
      } else if (error instanceof GraphError && error.kind === 'token') {
        const credential = await deps.connections.credentialFor(pub.platform);
        // A refused user token says nothing about the Page token: only catalog songs stop.
        if (credential.ok && usedUserToken) await dropUserToken(db, credential.credential.id);
        else if (credential.ok) {
          await deps.connections.markRevoked(credential.credential.id, message);
        }
      }
      if (transient && pub.attempts < deps.maxAttempts) {
        const next = new Date(now().getTime() + backoffMs(pub.attempts, deps.retryBaseSeconds));
        await requeuePublication(db, pub.id, { error: message, nextAttemptAt: next });
        result.requeued++;
        log(
          `publisher: post ${pub.post_id} attempt ${pub.attempts} failed, retrying at ${next.toISOString()}: ${message}`,
        );
        return;
      }
      const final =
        transient && pub.attempts >= deps.maxAttempts
          ? `gave up after ${pub.attempts} attempt(s): ${message}`
          : error instanceof Refused
            ? `not published: ${message}`
            : message;
      await failPublication(db, pub.id, final);
      result.failed++;
      log(`publisher: post ${pub.post_id} failed: ${final}`);
    }
  }

  return {
    async sweep() {
      const result: SweepResult = {
        ran: false,
        reason: null,
        published: 0,
        requeued: 0,
        failed: 0,
        released: 0,
      };
      if (!deps.enabled) return { ...result, reason: 'PUBLISHING_ENABLED is off' };
      const blocked = blockedPlatforms();
      if (blocked.size === API_PLATFORM_COUNT) {
        const reason =
          deps.setupMissing.length > 0
            ? `the API mode is not set up: missing ${deps.setupMissing.join(', ')}`
            : [...new Set(blocked.values())].join('; ');
        log(`publisher: ${reason}`);
        return { ...result, reason };
      }
      result.ran = true;
      // A platform whose app is not set up is left alone: its posts stay scheduled.
      const due = await listDuePosts(db, {
        brandId,
        disabledPlatforms: [...new Set([...deps.disabledPlatforms, ...blocked.keys()])],
        now: now(),
      });
      for (const { postId, versionId } of due) {
        const pub = await claimPublication(db, { postId, versionId, leaseMs, now: now() });
        if (pub) await attempt(pub, result);
      }
      return result;
    },
  };
}
