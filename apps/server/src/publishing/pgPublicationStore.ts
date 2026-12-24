import { sql } from 'kysely';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { ManualPostingEvent } from '@social-autopilot/core';
import type { Database, ExternalSchedulesTable, ManualPostingEventsTable } from '../db/types.js';
import { StoreError } from '../store/errors.js';
import { toPublication, undoManualPublication, writePublished } from '../store/publications.js';
import type {
  ElsewhereState,
  PostingState,
  PublicationStore,
  PublicationTx,
  ReadyCandidate,
  ReminderStore,
} from './publicationStore.js';

/**
 * The publication store on the database: the shared `publications` table of migration 0008
 * (written through store/publications.ts, whose triggers move the post) and the
 * `manual_posting_events` of migration 0009.
 */

type Db = Kysely<Database>;

export const toPostingEvent = (row: Selectable<ManualPostingEventsTable>): ManualPostingEvent => ({
  id: row.id,
  postId: row.post_id,
  postVersionId: row.post_version_id,
  publicationId: row.publication_id,
  kind: row.kind,
  by: row.actor,
  reason: row.reason,
  permalink: row.permalink,
  scheduledFor: row.scheduled_for ? row.scheduled_for.toISOString() : null,
  at: row.at.toISOString(),
});

export const toElsewhere = (row: Selectable<ExternalSchedulesTable>): ElsewhereState => ({
  versionId: row.post_version_id,
  scheduledFor: row.scheduled_for,
  by: row.scheduled_by,
  markedAt: row.marked_at,
  previousAt: row.previous_at,
});

function txOf(trx: Transaction<Database>, postId: string): PublicationTx {
  let locked: { id: string; brand_id: string; platform: PostingState['platform'] } | null = null;
  const requireLocked = () => {
    if (!locked) throw new StoreError('not_found', `post ${postId} not found`);
    return locked;
  };
  return {
    async state(): Promise<PostingState | null> {
      const post = await trx
        .selectFrom('posts')
        .selectAll()
        .where('id', '=', postId)
        .forUpdate()
        .executeTakeFirst();
      if (!post) return null;
      locked = { id: post.id, brand_id: post.brand_id, platform: post.platform };
      const [latest, connection, elsewhere] = await Promise.all([
        trx
          .selectFrom('post_versions')
          .select(['id', 'version_number'])
          .where('post_id', '=', postId)
          .orderBy('version_number', 'desc')
          .limit(1)
          .executeTakeFirst(),
        trx
          .selectFrom('platform_connections')
          .select('mode')
          .where('brand_id', '=', post.brand_id)
          .where('platform', '=', post.platform)
          .executeTakeFirst(),
        trx
          .selectFrom('external_schedules')
          .selectAll()
          .where('post_id', '=', postId)
          .executeTakeFirst(),
      ]);
      let latestApproved = false;
      let blockingReasons: string[] = [];
      if (latest) {
        const approval = await trx
          .selectFrom('approvals')
          .select('id')
          .where('post_version_id', '=', latest.id)
          .where('decision', '=', 'approved')
          .executeTakeFirst();
        latestApproved = !!approval;
        const { rows } = await sql<{ reasons: string[] }>`
          select version_blocking_reasons(${latest.id}::uuid) as reasons
        `.execute(trx);
        blockingReasons = rows[0]?.reasons ?? [];
      }
      return {
        postId: post.id,
        brandId: post.brand_id,
        platform: post.platform,
        format: post.format,
        status: post.status,
        scheduledAt: post.scheduled_at,
        publishedAt: post.published_at,
        manual: post.publish_mode === 'manual' || (connection?.mode ?? 'manual') === 'manual',
        latestVersionId: latest?.id ?? null,
        latestVersionNumber: latest?.version_number ?? 0,
        latestApproved,
        blockingReasons,
        elsewhere: elsewhere ? toElsewhere(elsewhere) : null,
      };
    },
    async currentPublished() {
      const row = await trx
        .selectFrom('publications')
        .selectAll()
        .where('post_id', '=', postId)
        .where('status', '=', 'published')
        .executeTakeFirst();
      return row ? toPublication(row) : null;
    },
    async recordPosted(input) {
      const post = requireLocked();
      const publication = await writePublished(trx, {
        post,
        versionId: input.versionId,
        mode: 'manual',
        by: input.by,
        externalId: null,
        permalink: input.permalink,
        note: null,
        now: input.at,
      });
      await trx
        .insertInto('manual_posting_events')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: input.versionId,
          publication_id: publication.id,
          kind: 'posted',
          actor: input.by,
          reason: null,
          permalink: input.permalink,
          at: input.at,
        })
        .execute();
      return publication;
    },
    async recordUndo(publicationId, input) {
      const post = requireLocked();
      const row = await trx
        .selectFrom('publications')
        .select('post_version_id')
        .where('id', '=', publicationId)
        .where('post_id', '=', post.id)
        .executeTakeFirst();
      if (!row) throw new StoreError('not_found', `publication ${publicationId} not found`);
      // The event first: the database allows the undo only in the transaction that recorded it.
      await trx
        .insertInto('manual_posting_events')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: row.post_version_id,
          publication_id: publicationId,
          kind: 'undone',
          actor: input.by,
          reason: input.reason,
          permalink: null,
          at: input.at,
        })
        .execute();
      return undoManualPublication(trx, publicationId);
    },
    async recordNotPosted(input) {
      const post = requireLocked();
      const event = await trx
        .insertInto('manual_posting_events')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: input.versionId,
          publication_id: null,
          kind: 'not_posted',
          actor: input.by,
          reason: input.reason,
          permalink: null,
          at: input.at,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      // Its schedule elsewhere goes with it (the database allows it after this event).
      await trx.deleteFrom('external_schedules').where('post_id', '=', post.id).execute();
      // Not a publication's move: the post leaves the schedule, as an unschedule would.
      await trx
        .updateTable('posts')
        .set({ status: 'draft', scheduled_at: null, updated_at: new Date() })
        .where('id', '=', post.id)
        .where('status', 'in', ['approved', 'scheduled'])
        .execute();
      return toPostingEvent(event);
    },
    async recordScheduled(input) {
      const post = requireLocked();
      const current = await trx
        .selectFrom('posts')
        .select('scheduled_at')
        .where('id', '=', post.id)
        .executeTakeFirstOrThrow();
      // The event first: the database accepts the schedule only with it.
      const event = await trx
        .insertInto('manual_posting_events')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: input.versionId,
          publication_id: null,
          kind: 'scheduled',
          actor: input.by,
          reason: null,
          permalink: null,
          scheduled_for: input.scheduledFor,
          at: input.at,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('external_schedules')
        .values({
          post_id: post.id,
          brand_id: post.brand_id,
          post_version_id: input.versionId,
          platform: post.platform,
          scheduled_for: input.scheduledFor,
          scheduled_by: input.by,
          marked_at: input.at,
          previous_at: current.scheduled_at,
        })
        .execute();
      await trx
        .updateTable('posts')
        .set({ status: 'scheduled', scheduled_at: input.scheduledFor, updated_at: new Date() })
        .where('id', '=', post.id)
        .execute();
      return toPostingEvent(event);
    },
    async recordUnscheduled(input) {
      const post = requireLocked();
      const schedule = await trx
        .selectFrom('external_schedules')
        .selectAll()
        .where('post_id', '=', post.id)
        .executeTakeFirst();
      if (!schedule) throw new StoreError('conflict', `post ${post.id} is not scheduled elsewhere`);
      const event = await trx
        .insertInto('manual_posting_events')
        .values({
          brand_id: post.brand_id,
          post_id: post.id,
          post_version_id: schedule.post_version_id,
          publication_id: null,
          kind: 'unscheduled',
          actor: input.by,
          reason: input.reason,
          permalink: null,
          at: input.at,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx.deleteFrom('external_schedules').where('post_id', '=', post.id).execute();
      await trx
        .updateTable('posts')
        .set({
          status: schedule.previous_at ? 'scheduled' : 'approved',
          scheduled_at: schedule.previous_at,
          updated_at: new Date(),
        })
        .where('id', '=', post.id)
        .where('status', '=', 'scheduled')
        .execute();
      return toPostingEvent(event);
    },
  };
}

export function createPgPublicationStore(db: Db): PublicationStore {
  return {
    withPost: (postId, fn) => db.transaction().execute((trx) => fn(txOf(trx, postId))),
    async history(postId) {
      const [events, published, elsewhere] = await Promise.all([
        db
          .selectFrom('manual_posting_events')
          .selectAll()
          .where('post_id', '=', postId)
          .orderBy('at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id')
          .execute(),
        db
          .selectFrom('publications')
          .selectAll()
          .where('post_id', '=', postId)
          .where('status', '=', 'published')
          .executeTakeFirst(),
        db
          .selectFrom('external_schedules')
          .selectAll()
          .where('post_id', '=', postId)
          .executeTakeFirst(),
      ]);
      return {
        events: events.map(toPostingEvent),
        published: published ? toPublication(published) : null,
        elsewhere: elsewhere ? toElsewhere(elsewhere) : null,
      };
    },
    async readyToPost(brandId, range): Promise<ReadyCandidate[]> {
      const { rows } = await sql<{
        post_id: string;
        brand_id: string;
        platform: ReadyCandidate['platform'];
        format: ReadyCandidate['format'];
        status: ReadyCandidate['status'];
        scheduled_at: Date;
        version_id: string;
        version_number: number;
        topic_title: string | null;
        content: { text?: string; thread?: string[] };
        es_version_id: string | null;
        es_scheduled_for: Date | null;
        es_by: string | null;
        es_marked_at: Date | null;
        es_previous_at: Date | null;
      }>`
        select p.id as post_id, p.brand_id, p.platform, p.format, p.status, p.scheduled_at,
               v.id as version_id, v.version_number, t.title as topic_title, v.content,
               es.post_version_id as es_version_id, es.scheduled_for as es_scheduled_for,
               es.scheduled_by as es_by, es.marked_at as es_marked_at,
               es.previous_at as es_previous_at
          from posts p
          left join topics t on t.id = p.topic_id
          left join external_schedules es on es.post_id = p.id
          left join platform_connections c
            on c.brand_id = p.brand_id and c.platform = p.platform
          join lateral (
            select id, version_number, content from post_versions
              where post_id = p.id order by version_number desc limit 1
          ) v on true
          where p.brand_id = ${brandId}
            and p.status = 'scheduled'
            and p.scheduled_at >= ${range.from}
            and p.scheduled_at < ${range.to}
            and (p.publish_mode = 'manual' or coalesce(c.mode, 'manual') = 'manual')
            and exists (
              select 1 from approvals a
                where a.post_version_id = v.id and a.decision = 'approved'
            )
            and cardinality(version_blocking_reasons(v.id)) = 0
          order by p.scheduled_at, p.platform, p.id
          limit 500
      `.execute(db);
      return rows.map((r) => ({
        postId: r.post_id,
        brandId: r.brand_id,
        platform: r.platform,
        format: r.format,
        status: r.status,
        scheduledAt: r.scheduled_at,
        versionId: r.version_id,
        versionNumber: r.version_number,
        topicTitle: r.topic_title,
        text: r.content.thread?.[0] ?? r.content.text ?? '',
        elsewhere:
          r.es_version_id && r.es_scheduled_for && r.es_by && r.es_marked_at
            ? {
                versionId: r.es_version_id,
                scheduledFor: new Date(r.es_scheduled_for),
                by: r.es_by,
                markedAt: new Date(r.es_marked_at),
                previousAt: r.es_previous_at ? new Date(r.es_previous_at) : null,
              }
            : null,
      }));
    },
  };
}

export function createPgReminderStore(db: Db): ReminderStore {
  return {
    async claim(postId, scheduledAt, { now, maxAttempts, retryAfterMs }) {
      const retryBefore = new Date(now.getTime() - retryAfterMs);
      const { rows } = await sql<{ post_id: string }>`
        insert into manual_reminders (post_id, scheduled_at, attempts, last_attempt_at)
          values (${postId}, ${scheduledAt}, 1, ${now})
          on conflict (post_id, scheduled_at) do update
            set attempts = manual_reminders.attempts + 1, last_attempt_at = ${now}
            where manual_reminders.sent_at is null
              and manual_reminders.attempts < ${maxAttempts}
              and manual_reminders.last_attempt_at <= ${retryBefore}
          returning post_id
      `.execute(db);
      return rows.length > 0;
    },
    async markSent(postId, scheduledAt, at) {
      await db
        .updateTable('manual_reminders')
        .set({ sent_at: at, last_error: null })
        .where('post_id', '=', postId)
        .where('scheduled_at', '=', scheduledAt)
        .execute();
    },
    async markFailed(postId, scheduledAt, error) {
      await db
        .updateTable('manual_reminders')
        .set({ last_error: error.slice(0, 500) })
        .where('post_id', '=', postId)
        .where('scheduled_at', '=', scheduledAt)
        .execute();
    },
  };
}
