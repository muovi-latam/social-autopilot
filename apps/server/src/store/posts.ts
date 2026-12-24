import type { Kysely, Transaction } from 'kysely';
import type {
  AddVersionInput,
  Approval,
  CreatePostInput,
  PostDetail,
  PostVersion,
  ReviewVersionInput,
  SchedulePostInput,
} from '@social-autopilot/core';
import {
  addVersionSchema,
  createPostSchema,
  draftCheckBlocking,
  reviewVersionSchema,
  schedulePostSchema,
} from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { renderCostByVersion } from './costs.js';
import { StoreError, notFound } from './errors.js';
import { listPublications } from './publications.js';
import { combineChecks, currentRender, listRenderSets } from './renders.js';
import { reviewVersions } from './reviews.js';
import { toApproval, toPost, toVersion } from './rows.js';

/**
 * Posts, their versions and their approvals (docs/design.md §1 steps 4–7, §7).
 *
 * Every rule here is checked in code and enforced again by the triggers in migration 0001:
 * a post leaves draft only with an approval of its latest version, and a new version sends
 * an approved or scheduled post back to draft.
 */

type Db = Kysely<Database>;

export async function lockPost(trx: Transaction<Database>, postId: string) {
  const post = await trx
    .selectFrom('posts')
    .selectAll()
    .where('id', '=', postId)
    .forUpdate()
    .executeTakeFirst();
  if (!post) throw notFound('post', postId);
  return post;
}

/**
 * Refuses moving or unscheduling a post scheduled in the platform's own tool (issue #46); the
 * database refuses it too (migration 0011).
 */
async function refuseIfScheduledElsewhere(
  trx: Transaction<Database>,
  post: { id: string; platform: string },
) {
  const elsewhere = await trx
    .selectFrom('external_schedules')
    .select('post_id')
    .where('post_id', '=', post.id)
    .executeTakeFirst();
  if (elsewhere) {
    throw new StoreError(
      'conflict',
      `post ${post.id} is scheduled on ${post.platform}; undo that or mark it as not posted first`,
    );
  }
}

export async function latestVersion(db: Db, postId: string) {
  return db
    .selectFrom('post_versions')
    .selectAll()
    .where('post_id', '=', postId)
    .orderBy('version_number', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export async function insertVersion(
  trx: Transaction<Database>,
  postId: string,
  versionNumber: number,
  data: {
    content: PostVersion['content'];
    templateId?: string | null;
    createdBy: string;
    instruction?: string | null;
    checks?: PostVersion['checks'];
    quality?: PostVersion['quality'];
    generation?: PostVersion['generation'] | undefined;
  },
) {
  return trx
    .insertInto('post_versions')
    .values({
      post_id: postId,
      version_number: versionNumber,
      content: JSON.stringify(data.content),
      template_id: data.templateId ?? null,
      created_by: data.createdBy,
      instruction: data.instruction ?? null,
      checks: JSON.stringify(data.checks ?? []),
      quality: JSON.stringify(data.quality ?? []),
      generation: data.generation ? JSON.stringify(data.generation) : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function getPost(db: Db, postId: string): Promise<PostDetail | null> {
  const post = await db.selectFrom('posts').selectAll().where('id', '=', postId).executeTakeFirst();
  if (!post) return null;
  const [versions, approvals, signals] = await Promise.all([
    db
      .selectFrom('post_versions')
      .selectAll()
      .where('post_id', '=', postId)
      .orderBy('version_number')
      .execute(),
    db
      .selectFrom('approvals')
      .selectAll()
      .where('post_id', '=', postId)
      .orderBy('created_at')
      .execute(),
    post.topic_id
      ? db
          .selectFrom('topic_signals')
          .select('signal_id')
          .where('topic_id', '=', post.topic_id)
          .orderBy('signal_id')
          .execute()
      : Promise.resolve([]),
  ]);
  const [renderSets, costs, publications, elsewhere] = await Promise.all([
    listRenderSets(db, [postId]),
    renderCostByVersion(
      db,
      versions.map((v) => v.id),
    ),
    listPublications(db, [postId]),
    db
      .selectFrom('external_schedules')
      .selectAll()
      .where('post_id', '=', postId)
      .executeTakeFirst(),
  ]);
  const renders = renderSets.get(postId) ?? [];
  const parsed = versions.map(toVersion);
  const reviews = await reviewVersions(db, parsed, renders);
  return {
    ...toPost(post),
    versions: parsed.map((version) => {
      const row = version;
      return {
        ...version,
        approvals: approvals
          .filter((approval) => approval.post_version_id === row.id)
          .map(toApproval),
        renderCostUsd: costs.get(row.id) ?? 0,
        allChecks: combineChecks(version.checks, currentRender(renders, row.id)?.checks ?? []),
        review: reviews.get(row.id) ?? null,
      };
    }),
    signalIds: signals.map((row) => row.signal_id),
    renders,
    publications: publications.get(postId) ?? [],
    scheduledElsewhere: elsewhere
      ? {
          versionId: elsewhere.post_version_id,
          scheduledFor: elsewhere.scheduled_for.toISOString(),
          by: elsewhere.scheduled_by,
          markedAt: elsewhere.marked_at.toISOString(),
        }
      : null,
  };
}

/** Every post of the given topics, with versions and approvals, oldest first. */
export async function listPostsForTopics(
  db: Db,
  topicIds: readonly string[],
): Promise<PostDetail[]> {
  if (topicIds.length === 0) return [];
  const rows = await db
    .selectFrom('posts')
    .select('id')
    .where('topic_id', 'in', [...new Set(topicIds)])
    .orderBy('created_at')
    .orderBy('platform')
    .execute();
  const posts: PostDetail[] = [];
  for (const row of rows) {
    const post = await getPost(db, row.id);
    if (post) posts.push(post);
  }
  return posts;
}

export async function requirePost(db: Db, postId: string): Promise<PostDetail> {
  const post = await getPost(db, postId);
  if (!post) throw notFound('post', postId);
  return post;
}

/** Drafts a post for one platform from an approved topic, with its first version. */
export async function createPost(db: Db, input: CreatePostInput): Promise<PostDetail> {
  const data = createPostSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const topic = await trx
      .selectFrom('topics')
      .selectAll()
      .where('id', '=', data.topicId)
      .forUpdate()
      .executeTakeFirst();
    if (!topic) throw notFound('topic', data.topicId);
    if (topic.status !== 'approved' && topic.status !== 'drafted') {
      throw new StoreError(
        'not_approved',
        `topic ${data.topicId} is ${topic.status}; only approved topics are drafted`,
      );
    }
    const existing = await trx
      .selectFrom('posts')
      .select('id')
      .where('topic_id', '=', topic.id)
      .where('platform', '=', data.platform)
      .executeTakeFirst();
    if (existing) {
      throw new StoreError(
        'conflict',
        `topic ${topic.id} already has a ${data.platform} post (${existing.id}); add a version to it`,
      );
    }
    const post = await trx
      .insertInto('posts')
      .values({
        brand_id: topic.brand_id,
        topic_id: topic.id,
        platform: data.platform,
        format: data.format ?? topic.format,
        publish_mode: data.publishMode,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await insertVersion(trx, post.id, 1, data);
    if (topic.status === 'approved') {
      await trx
        .updateTable('topics')
        .set({ status: 'drafted', updated_at: new Date() })
        .where('id', '=', topic.id)
        .execute();
    }
    return requirePost(trx, post.id);
  });
}

/**
 * Adds a version (an edit, by hand or from an instruction). An approved or scheduled post
 * goes back to draft (trigger), and so does a rejected one (here). Published posts are final.
 */
export async function addVersion(db: Db, input: AddVersionInput): Promise<PostVersion> {
  const data = addVersionSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const post = await lockPost(trx, data.postId);
    if (post.status === 'published') {
      throw new StoreError('conflict', `post ${post.id} is already published`);
    }
    const latest = await latestVersion(trx, post.id);
    if (data.baseVersionId && latest?.id !== data.baseVersionId) {
      throw new StoreError(
        'conflict',
        `the edit was made on an older version; the post is at version ${latest?.version_number ?? 0}: reload and edit the latest`,
      );
    }
    const version = await insertVersion(trx, post.id, (latest?.version_number ?? 0) + 1, data);
    if (post.status === 'rejected' || post.status === 'failed') {
      await trx
        .updateTable('posts')
        .set({ status: 'draft', updated_at: new Date() })
        .where('id', '=', post.id)
        .execute();
    }
    return toVersion(version);
  });
}

/** Loads the version under review and its post (locked), and refuses anything but the latest. */
async function lockForReview(trx: Transaction<Database>, postVersionId: string) {
  const version = await trx
    .selectFrom('post_versions')
    .select(['id', 'post_id', 'version_number'])
    .where('id', '=', postVersionId)
    .executeTakeFirst();
  if (!version) throw notFound('post version', postVersionId);
  const post = await lockPost(trx, version.post_id);
  const latest = await latestVersion(trx, post.id);
  if (latest?.id !== version.id) {
    throw new StoreError(
      'conflict',
      `version ${version.version_number} is not the latest (${latest?.version_number}); review the latest version`,
    );
  }
  return { version, post };
}

/**
 * Refuses a version that uses a library item that cannot be used any more (consent withdrawn,
 * item deleted). The trigger of migration 0005 refuses it too.
 */
async function assertMediaUsable(trx: Transaction<Database>, postVersionId: string) {
  const blocked = await trx
    .selectFrom('media_usages as u')
    .innerJoin('media_items as m', 'm.id', 'u.media_id')
    .select(['u.slot', 'm.id', 'm.deleted_at'])
    .where('u.post_version_id', '=', postVersionId)
    .where('m.usable', '=', false)
    .execute();
  if (blocked.length > 0) {
    const what = blocked
      .map(
        (b) => `${b.slot}: ${b.deleted_at ? 'deleted' : 'shows people without recorded consent'}`,
      )
      .join('; ');
    throw new StoreError(
      'conflict',
      `the version uses library media that cannot be used (${what})`,
    );
  }
}

/**
 * The review of one version as the approval gate sees it, read inside the approval's
 * transaction (after the acknowledgements given with it are written).
 */
async function reviewForGate(trx: Transaction<Database>, postId: string, versionId: string) {
  const row = await trx
    .selectFrom('post_versions')
    .selectAll()
    .where('id', '=', versionId)
    .executeTakeFirstOrThrow();
  const version = toVersion(row);
  const renders = (await listRenderSets(trx, [postId])).get(postId) ?? [];
  const review = (await reviewVersions(trx, [version], renders)).get(version.id);
  if (!review) throw notFound('post version', versionId);
  return { version, review };
}

/**
 * Records the approver's acknowledgements of figure and quote checks on this version. Each id
 * must name a `check_figure` or `check_quote` of the version; one already acknowledged is kept.
 */
async function acknowledge(
  trx: Transaction<Database>,
  version: PostVersion,
  ids: readonly string[],
  by: string,
) {
  for (const id of new Set(ids)) {
    const index = Number(id.slice('draft:'.length));
    const check = version.checks[index];
    if (!check || draftCheckBlocking(check) !== 'unless_acknowledged') {
      throw new StoreError(
        'invalid',
        `${id} is not a figure or quote check of version ${version.versionNumber}`,
      );
    }
    await trx
      .insertInto('check_acknowledgements')
      .values({
        post_version_id: version.id,
        check_index: index,
        code: check.code as 'check_figure' | 'check_quote',
        match: check.match ?? null,
        acknowledged_by: by,
      })
      .onConflict((oc) => oc.columns(['post_version_id', 'check_index']).doNothing())
      .execute();
  }
}

/**
 * A person approves the latest version of a draft post; the post becomes approved. Refused
 * (StoreError `blocked`, with the checks in `details.blocking`) while any blocking check stands
 * on the version: there is no option, setting or flag that skips this, and the trigger of
 * migration 0007 refuses the approval row too. Figures and quotes the approver checked are
 * acknowledged in the same transaction, so a refused approval records nothing.
 */
export async function approveVersion(db: Db, input: ReviewVersionInput): Promise<Approval> {
  const data = reviewVersionSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const { version, post } = await lockForReview(trx, data.postVersionId);
    if (post.status !== 'draft') {
      throw new StoreError('conflict', `post ${post.id} is ${post.status}, not draft`);
    }
    const before = await reviewForGate(trx, post.id, version.id);
    await acknowledge(trx, before.version, data.acknowledgements, data.approver);
    const { review } = await reviewForGate(trx, post.id, version.id);
    const blocking = review.checks.filter((c) => c.blocking);
    if (blocking.length > 0) {
      throw new StoreError(
        'blocked',
        `approval refused: ${blocking.length} blocking check(s) on version ${version.version_number}: ` +
          blocking.map((c) => `${c.code} (${c.location})`).join('; '),
        { blocking },
      );
    }
    await assertMediaUsable(trx, version.id);
    const approval = await trx
      .insertInto('approvals')
      .values({
        post_id: post.id,
        post_version_id: version.id,
        approver: data.approver,
        decision: 'approved',
        note: data.note ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('posts')
      .set({ status: 'approved', updated_at: new Date() })
      .where('id', '=', post.id)
      .execute();
    return toApproval(approval);
  });
}

/** A person rejects the latest version; the post stops until a new version is drafted. */
export async function rejectVersion(db: Db, input: ReviewVersionInput): Promise<Approval> {
  const data = reviewVersionSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const { version, post } = await lockForReview(trx, data.postVersionId);
    if (!['draft', 'approved', 'scheduled'].includes(post.status)) {
      throw new StoreError('conflict', `post ${post.id} is ${post.status}`);
    }
    const approval = await trx
      .insertInto('approvals')
      .values({
        post_id: post.id,
        post_version_id: version.id,
        approver: data.approver,
        decision: 'rejected',
        note: data.note ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('posts')
      .set({ status: 'rejected', updated_at: new Date() })
      .where('id', '=', post.id)
      .execute();
    return toApproval(approval);
  });
}

/** Schedules (or reschedules) an approved post. Refused without an approval of the latest version. */
export async function schedulePost(db: Db, input: SchedulePostInput): Promise<PostDetail> {
  const data = schedulePostSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const post = await lockPost(trx, data.postId);
    if (post.status !== 'approved' && post.status !== 'scheduled') {
      throw new StoreError('not_approved', `post ${post.id} is ${post.status}; approve it first`);
    }
    await refuseIfScheduledElsewhere(trx, post);
    const latest = await latestVersion(trx, post.id);
    const approved =
      latest &&
      (await trx
        .selectFrom('approvals')
        .select('id')
        .where('post_version_id', '=', latest.id)
        .where('decision', '=', 'approved')
        .executeTakeFirst());
    if (!approved) {
      throw new StoreError(
        'not_approved',
        `post ${post.id} has no approval for its latest version`,
      );
    }
    await assertMediaUsable(trx, latest.id);
    // The post goes out the way its platform is set up now (issue #23): API or by hand.
    const connection = await trx
      .selectFrom('platform_connections')
      .select('mode')
      .where('brand_id', '=', post.brand_id)
      .where('platform', '=', post.platform)
      .executeTakeFirst();
    await trx
      .updateTable('posts')
      .set({
        status: 'scheduled',
        scheduled_at: data.scheduledAt,
        publish_mode: connection?.mode ?? 'manual',
        updated_at: new Date(),
      })
      .where('id', '=', post.id)
      .execute();
    return requirePost(trx, post.id);
  });
}

/** Takes a scheduled post off the calendar: it stays approved, with no time. */
export async function unschedulePost(db: Db, postId: string): Promise<PostDetail> {
  return db.transaction().execute(async (trx) => {
    const post = await lockPost(trx, postId);
    if (post.status !== 'scheduled') {
      throw new StoreError('conflict', `post ${post.id} is ${post.status}, not scheduled`);
    }
    await refuseIfScheduledElsewhere(trx, post);
    await trx
      .updateTable('posts')
      .set({ status: 'approved', scheduled_at: null, updated_at: new Date() })
      .where('id', '=', post.id)
      .execute();
    return requirePost(trx, post.id);
  });
}
