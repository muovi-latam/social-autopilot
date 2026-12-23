import { sql } from 'kysely';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { Platform, Publication, PublishMode } from '@social-autopilot/core';
import type { Database, PublicationsTable } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { latestVersion, lockPost } from './posts.js';
import { isoOrNull, iso } from './rows.js';

/**
 * Publications (issue #12, migration 0008): one row per post, version and platform. This module
 * owns the moves a publication makes and, through the triggers of migration 0008, the post's
 * `published` and `failed` statuses. Both publishing modes use it: the worker (`api`) through
 * claim → complete / requeue / fail, and a person who posted by hand (`manual`) through
 * `markPublished`.
 */

type Db = Kysely<Database>;
type Trx = Transaction<Database>;

/** Who the worker records as the publisher. */
export const PUBLISHER = 'publisher';

export const toPublication = (row: Selectable<PublicationsTable>): Publication => ({
  id: row.id,
  postId: row.post_id,
  postVersionId: row.post_version_id,
  platform: row.platform,
  mode: row.mode,
  status: row.status,
  attempts: row.attempts,
  externalId: row.external_id,
  permalink: row.permalink,
  error: row.error,
  publishedBy: row.published_by,
  nextAttemptAt: isoOrNull(row.next_attempt_at),
  publishedAt: isoOrNull(row.published_at),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

/** Every publication of the posts, newest first per post. */
export async function listPublications(
  db: Db | Trx,
  postIds: readonly string[],
): Promise<Map<string, Publication[]>> {
  const out = new Map<string, Publication[]>();
  if (postIds.length === 0) return out;
  const rows = await db
    .selectFrom('publications')
    .selectAll()
    .where('post_id', 'in', [...new Set(postIds)])
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .execute();
  for (const row of rows) {
    out.set(row.post_id, [...(out.get(row.post_id) ?? []), toPublication(row)]);
  }
  return out;
}

export async function getPublicationRow(db: Db | Trx, id: string) {
  return db.selectFrom('publications').selectAll().where('id', '=', id).executeTakeFirst();
}

export interface DueFilter {
  brandId: string;
  /** PUBLISHING_DISABLED_PLATFORMS: their posts are not picked (they stay scheduled). */
  disabledPlatforms: readonly Platform[];
  now: Date;
  limit?: number;
}

/**
 * Posts the worker may publish now: scheduled, due, in API mode on a platform in API mode,
 * neither the brand nor the platform paused, the platform not switched off, and the latest
 * version without a publication that is final or held by another worker. Manual posts are
 * never picked.
 */
export async function listDuePosts(
  db: Db,
  filter: DueFilter,
): Promise<{ postId: string; versionId: string }[]> {
  const now = filter.now;
  let query = db
    .selectFrom('posts as p')
    .innerJoin('brands as b', 'b.id', 'p.brand_id')
    .innerJoin('platform_connections as c', (join) =>
      join.onRef('c.brand_id', '=', 'p.brand_id').onRef('c.platform', '=', 'p.platform'),
    )
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('post_versions')
          .select('id')
          .whereRef('post_id', '=', 'p.id')
          .orderBy('version_number', 'desc')
          .limit(1)
          .as('v'),
      (join) => join.onTrue(),
    )
    .leftJoin('publications as pub', (join) =>
      join.onRef('pub.post_id', '=', 'p.id').onRef('pub.post_version_id', '=', 'v.id'),
    )
    .select(['p.id as postId', 'v.id as versionId'])
    .where('p.brand_id', '=', filter.brandId)
    .where('p.status', '=', 'scheduled')
    .where('p.scheduled_at', '<=', now)
    .where('p.publish_mode', '=', 'api')
    .where('c.mode', '=', 'api')
    .where('c.paused_at', 'is', null)
    .where('b.publishing_paused_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('pub.id', 'is', null),
        eb.and([
          eb('pub.status', '=', 'queued'),
          eb.or([eb('pub.next_attempt_at', 'is', null), eb('pub.next_attempt_at', '<=', now)]),
        ]),
        eb.and([eb('pub.status', '=', 'publishing'), eb('pub.locked_until', '<', now)]),
      ]),
    );
  if (filter.disabledPlatforms.length > 0) {
    query = query.where('p.platform', 'not in', [...filter.disabledPlatforms]);
  }
  return query
    .orderBy('p.scheduled_at')
    .limit(filter.limit ?? 20)
    .execute();
}

/**
 * Claims the publication of a post's latest version for one attempt: creates it, or takes a
 * queued one whose time came, or one whose worker died (lease ran out). Returns null when
 * another worker holds it, the post moved on, or it is final. Two workers never both get it.
 */
export async function claimPublication(
  db: Db,
  input: { postId: string; versionId: string; leaseMs: number; now: Date },
): Promise<Selectable<PublicationsTable> | null> {
  return db.transaction().execute(async (trx) => {
    const post = await trx
      .selectFrom('posts')
      .selectAll()
      .where('id', '=', input.postId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!post || post.status !== 'scheduled') return null;
    const latest = await latestVersion(trx, post.id);
    if (!latest || latest.id !== input.versionId) return null;
    const lockedUntil = new Date(input.now.getTime() + input.leaseMs);
    const existing = await trx
      .selectFrom('publications')
      .selectAll()
      .where('post_id', '=', post.id)
      .where('post_version_id', '=', latest.id)
      .where('platform', '=', post.platform)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      return trx
        .insertInto('publications')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: latest.id,
          platform: post.platform,
          mode: 'api',
          status: 'publishing',
          attempts: 1,
          locked_until: lockedUntil,
          started_at: input.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    const ready =
      (existing.status === 'queued' &&
        (!existing.next_attempt_at || existing.next_attempt_at <= input.now)) ||
      (existing.status === 'publishing' &&
        (!existing.locked_until || existing.locked_until < input.now));
    if (!ready) return null;
    return trx
      .updateTable('publications')
      .set({
        status: 'publishing',
        mode: 'api',
        attempts: sql<number>`attempts + 1`,
        locked_until: lockedUntil,
        next_attempt_at: null,
        started_at: sql<Date>`coalesce(started_at, ${input.now})`,
      })
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
}

/** Saves what was created on the platform so far; only while this attempt holds it. */
export async function savePublicationProgress(
  db: Db,
  id: string,
  progress: unknown,
): Promise<void> {
  const result = await db
    .updateTable('publications')
    .set({ progress: JSON.stringify(progress ?? {}) })
    .where('id', '=', id)
    .where('status', '=', 'publishing')
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw new StoreError('conflict', `publication ${id} is no longer being published`);
  }
}

/**
 * The platform has the post: the publication is published (final) and, by the trigger of
 * migration 0008, so is the post, with its time and external id.
 */
export async function completePublication(
  db: Db,
  id: string,
  input: {
    externalId: string | null;
    permalink: string | null;
    publishedBy: string;
    note?: string | null;
  },
): Promise<void> {
  const result = await db
    .updateTable('publications')
    .set({
      status: 'published',
      external_id: input.externalId,
      permalink: input.permalink,
      published_by: input.publishedBy,
      published_at: new Date(),
      error: input.note ?? null,
      locked_until: null,
      next_attempt_at: null,
    })
    .where('id', '=', id)
    .where('status', '=', 'publishing')
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) {
    throw new StoreError('conflict', `publication ${id} is no longer being published`);
  }
}

/** A transient error: try again at `nextAttemptAt`; the post stays scheduled. */
export async function requeuePublication(
  db: Db,
  id: string,
  input: { error: string | null; nextAttemptAt: Date; refundAttempt?: boolean },
): Promise<void> {
  await db
    .updateTable('publications')
    .set({
      status: 'queued',
      error: input.error,
      next_attempt_at: input.nextAttemptAt,
      locked_until: null,
      ...(input.refundAttempt ? { attempts: sql<number>`greatest(attempts - 1, 0)` } : {}),
    })
    .where('id', '=', id)
    .where('status', '=', 'publishing')
    .execute();
}

/** Failed for good (until a person retries): the post becomes failed (trigger of 0008). */
export async function failPublication(db: Db, id: string, error: string): Promise<void> {
  await db
    .updateTable('publications')
    .set({ status: 'failed', error, locked_until: null, next_attempt_at: null })
    .where('id', '=', id)
    .where('status', '=', 'publishing')
    .execute();
}

/**
 * A person asks to try a failed post again: its publication of the latest version is queued
 * with its attempts reset, and the post goes back to scheduled (still needing an approval of
 * the latest version: trigger of migration 0001). A failed post with no publication of its
 * latest version is scheduled again as is.
 */
export async function retryPublication(
  db: Db,
  input: { postId: string; by: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  await db.transaction().execute(async (trx) => {
    const post = await lockPost(trx, input.postId);
    if (post.status !== 'failed') {
      throw new StoreError(
        'conflict',
        `post ${post.id} is ${post.status}; only a failed post can be retried`,
      );
    }
    const latest = await latestVersion(trx, post.id);
    if (!latest) throw notFound('version of post', post.id);
    await trx
      .updateTable('publications')
      .set({
        status: 'queued',
        attempts: 0,
        error: null,
        next_attempt_at: now,
      })
      .where('post_id', '=', post.id)
      .where('post_version_id', '=', latest.id)
      .where('status', '=', 'failed')
      .execute();
    await trx
      .updateTable('posts')
      .set({
        status: 'scheduled',
        scheduled_at: post.scheduled_at && post.scheduled_at > now ? post.scheduled_at : now,
        updated_at: now,
      })
      .where('id', '=', post.id)
      .execute();
  });
}

/**
 * Records a post as published (the manual path, issue #13, and any other publisher): one
 * publication for the latest version in `mode`, published by `by`. Refused for a post that is
 * not approved or scheduled, or already published; the post's approval of its latest version
 * is checked again by the trigger of migration 0001.
 */
export async function markPublished(
  db: Db,
  input: {
    postId: string;
    mode: PublishMode;
    by: string;
    externalId?: string | null;
    permalink?: string | null;
    note?: string | null;
  },
): Promise<Publication> {
  return db.transaction().execute(async (trx) => {
    const post = await lockPost(trx, input.postId);
    if (!['approved', 'scheduled', 'failed'].includes(post.status)) {
      throw new StoreError('conflict', `post ${post.id} is ${post.status}; approve it first`);
    }
    const latest = await latestVersion(trx, post.id);
    if (!latest) throw notFound('version of post', post.id);
    return writePublished(trx, {
      post,
      versionId: latest.id,
      mode: input.mode,
      by: input.by,
      externalId: input.externalId ?? null,
      permalink: input.permalink ?? null,
      note: input.note ?? null,
    });
  });
}

/**
 * Writes the publication of one version as `published`, inside the caller's transaction, which
 * holds the post's lock (`lockPost`) and has checked the post may be published: creates it, or
 * takes the one already there for that version (queued, failed, a worker's whose lease ran out,
 * or a manual one that was undone). The post becomes published by the trigger of migration 0008.
 */
export async function writePublished(
  trx: Trx,
  input: {
    post: { id: string; brand_id: string; platform: Platform };
    versionId: string;
    mode: PublishMode;
    by: string;
    externalId: string | null;
    permalink: string | null;
    note: string | null;
    now?: Date;
  },
): Promise<Publication> {
  const { post } = input;
  const existing = await trx
    .selectFrom('publications')
    .selectAll()
    .where('post_id', '=', post.id)
    .where('post_version_id', '=', input.versionId)
    .where('platform', '=', post.platform)
    .forUpdate()
    .executeTakeFirst();
  if (
    existing?.status === 'publishing' &&
    existing.locked_until &&
    existing.locked_until > new Date()
  ) {
    throw new StoreError('conflict', `post ${post.id} is being published by the worker right now`);
  }
  const values = {
    mode: input.mode,
    status: 'published' as const,
    external_id: input.externalId,
    permalink: input.permalink,
    published_by: input.by,
    published_at: input.now ?? new Date(),
    error: input.note,
    locked_until: null,
    next_attempt_at: null,
  };
  const row = existing
    ? await trx
        .updateTable('publications')
        .set(values)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    : await trx
        .insertInto('publications')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: input.versionId,
          platform: post.platform,
          ...values,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
  return toPublication(row);
}

/**
 * Undoes a manual posting (issue #13): the publication goes back to `queued` and, by the
 * triggers of migration 0009, its post back to `scheduled` (or `approved`). The database allows
 * it only for a `manual` publication published less than 10 minutes ago, in the transaction
 * that recorded the `undone` event with its reason.
 */
export async function undoManualPublication(trx: Trx, id: string): Promise<Publication> {
  const row = await trx
    .updateTable('publications')
    .set({
      status: 'queued',
      published_at: null,
      published_by: null,
      external_id: null,
      permalink: null,
      error: null,
      next_attempt_at: null,
    })
    .where('id', '=', id)
    .where('mode', '=', 'manual')
    .where('status', '=', 'published')
    .returningAll()
    .executeTakeFirst();
  if (!row) throw new StoreError('conflict', `publication ${id} is not a manual posting to undo`);
  return toPublication(row);
}
