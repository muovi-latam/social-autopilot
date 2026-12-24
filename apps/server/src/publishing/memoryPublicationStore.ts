import { randomUUID } from 'node:crypto';
import type { ManualPostingEvent, Publication } from '@social-autopilot/core';
import { MANUAL_UNDO_WINDOW_MINUTES } from '@social-autopilot/core';
import type {
  PostingState,
  PublicationStore,
  ReadyCandidate,
  ReminderStore,
} from './publicationStore.js';

/**
 * An in-memory PublicationStore for tests, and the reference for what the database one does.
 * Posts are seeded with `seed`; writes run one at a time, as under the post's lock, and roll
 * back on an error. It plays the database's part too: one publication per post, version and
 * platform; the post follows its publication (published, and back on an undo); the approval
 * trigger refuses publishing an unapproved latest version; an undo is refused after the window;
 * a schedule elsewhere only for the approved, clear latest version of an approved or scheduled
 * post posted by hand, undone only within the window (migration 0011).
 */
export interface MemoryPost extends Omit<PostingState, 'elsewhere'> {
  topicTitle?: string | null;
  text?: string;
  elsewhere?: PostingState['elsewhere'];
}

export interface MemoryPublicationStore extends PublicationStore {
  seed(post: MemoryPost): void;
  post(postId: string): MemoryPost | undefined;
  publications(): Publication[];
  events(): ManualPostingEvent[];
}

const dbError = (message: string, code: string) => Object.assign(new Error(message), { code });

export function createMemoryPublicationStore(): MemoryPublicationStore {
  const posts = new Map<string, MemoryPost>();
  const rows: Publication[] = [];
  const events: ManualPostingEvent[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
  const addEvent = (
    event: Omit<ManualPostingEvent, 'id' | 'scheduledFor'> & { scheduledFor?: string | null },
  ): ManualPostingEvent => {
    const row = { id: randomUUID(), ...event, scheduledFor: event.scheduledFor ?? null };
    events.push(row);
    return { ...row };
  };

  return {
    seed(post) {
      posts.set(post.postId, structuredClone(post));
    },
    post: (postId) => posts.get(postId),
    publications: () => rows.map((r) => ({ ...r })),
    events: () => events.map((e) => ({ ...e })),
    withPost(postId, fn) {
      return serial(async () => {
        const snapshotPosts = structuredClone([...posts.entries()]);
        const snapshotRows = rows.map((r) => ({ ...r }));
        const snapshotEvents = events.map((e) => ({ ...e }));
        const requirePost = () => {
          const post = posts.get(postId);
          if (!post) throw dbError(`post ${postId} not found`, '23503');
          return post;
        };
        try {
          return await fn({
            async state() {
              const post = posts.get(postId);
              return post ? { ...structuredClone(post), elsewhere: post.elsewhere ?? null } : null;
            },
            async currentPublished() {
              const row = rows.find((r) => r.postId === postId && r.status === 'published');
              return row ? { ...row } : null;
            },
            async recordPosted(input) {
              const post = requirePost();
              // The approval trigger of migration 0001, on the post becoming published.
              if (!post.latestApproved) {
                throw dbError('no approval for the latest version', '23514');
              }
              const at = input.at.toISOString();
              let row = rows.find(
                (r) =>
                  r.postId === postId &&
                  r.postVersionId === input.versionId &&
                  r.platform === post.platform,
              );
              if (row && (row.status === 'published' || row.status === 'cancelled')) {
                throw dbError(`publication ${row.id} is already ${row.status}`, '23514');
              }
              const values = {
                mode: 'manual' as const,
                status: 'published' as const,
                externalId: null,
                permalink: input.permalink,
                error: null,
                publishedBy: input.by,
                publishedAt: at,
                nextAttemptAt: null,
                updatedAt: at,
              };
              if (row) {
                Object.assign(row, values);
              } else {
                row = {
                  id: randomUUID(),
                  postId,
                  postVersionId: input.versionId,
                  platform: post.platform,
                  attempts: 0,
                  createdAt: at,
                  ...values,
                };
                rows.push(row);
              }
              post.status = 'published';
              post.publishedAt = input.at;
              addEvent({
                postId,
                postVersionId: input.versionId,
                publicationId: row.id,
                kind: 'posted',
                by: input.by,
                reason: null,
                permalink: input.permalink,
                at,
              });
              return { ...row };
            },
            async recordUndo(publicationId, input) {
              const post = requirePost();
              const row = rows.find((r) => r.id === publicationId && r.postId === postId);
              const windowStart = input.at.getTime() - MANUAL_UNDO_WINDOW_MINUTES * 60_000;
              if (
                !row ||
                row.status !== 'published' ||
                row.mode !== 'manual' ||
                !row.publishedAt ||
                Date.parse(row.publishedAt) <= windowStart
              ) {
                throw dbError(`publication ${publicationId} cannot be undone`, '23514');
              }
              const at = input.at.toISOString();
              addEvent({
                postId,
                postVersionId: row.postVersionId,
                publicationId: row.id,
                kind: 'undone',
                by: input.by,
                reason: input.reason,
                permalink: null,
                at,
              });
              Object.assign(row, {
                status: 'queued',
                publishedAt: null,
                publishedBy: null,
                permalink: null,
                externalId: null,
                updatedAt: at,
              });
              post.status = post.scheduledAt ? 'scheduled' : 'approved';
              post.publishedAt = null;
              return { ...row };
            },
            async recordNotPosted(input) {
              const post = requirePost();
              const event = addEvent({
                postId,
                postVersionId: input.versionId,
                publicationId: null,
                kind: 'not_posted',
                by: input.by,
                reason: input.reason,
                permalink: null,
                at: input.at.toISOString(),
              });
              post.status = 'draft';
              post.scheduledAt = null;
              post.elsewhere = null;
              return event;
            },
            async recordScheduled(input) {
              const post = requirePost();
              // The guards of migration 0011.
              if (
                !post.manual ||
                (post.status !== 'approved' && post.status !== 'scheduled') ||
                post.latestVersionId !== input.versionId ||
                !post.latestApproved ||
                post.blockingReasons.length > 0 ||
                post.elsewhere ||
                input.scheduledFor.getTime() <= input.at.getTime()
              ) {
                throw dbError(`post ${postId} cannot be scheduled elsewhere`, '23514');
              }
              const event = addEvent({
                postId,
                postVersionId: input.versionId,
                publicationId: null,
                kind: 'scheduled',
                by: input.by,
                reason: null,
                permalink: null,
                scheduledFor: input.scheduledFor.toISOString(),
                at: input.at.toISOString(),
              });
              post.elsewhere = {
                versionId: input.versionId,
                scheduledFor: input.scheduledFor,
                by: input.by,
                markedAt: input.at,
                previousAt: post.scheduledAt,
              };
              post.status = 'scheduled';
              post.scheduledAt = input.scheduledFor;
              return event;
            },
            async recordUnscheduled(input) {
              const post = requirePost();
              const schedule = post.elsewhere;
              if (
                !schedule ||
                input.at.getTime() < schedule.markedAt.getTime() ||
                input.at.getTime() >=
                  schedule.markedAt.getTime() + MANUAL_UNDO_WINDOW_MINUTES * 60_000
              ) {
                throw dbError(`the schedule elsewhere of post ${postId} cannot be undone`, '23514');
              }
              const event = addEvent({
                postId,
                postVersionId: schedule.versionId,
                publicationId: null,
                kind: 'unscheduled',
                by: input.by,
                reason: input.reason,
                permalink: null,
                at: input.at.toISOString(),
              });
              post.elsewhere = null;
              if (post.status === 'scheduled') {
                post.status = schedule.previousAt ? 'scheduled' : 'approved';
                post.scheduledAt = schedule.previousAt;
              }
              return event;
            },
          });
        } catch (error) {
          // Roll back, as the transaction would.
          posts.clear();
          for (const [id, post] of snapshotPosts) posts.set(id, post);
          rows.splice(0, rows.length, ...snapshotRows);
          events.splice(0, events.length, ...snapshotEvents);
          throw error;
        }
      });
    },
    async history(postId) {
      const published = rows.find((r) => r.postId === postId && r.status === 'published');
      return {
        events: events
          .filter((e) => e.postId === postId)
          .reverse()
          .map((e) => ({ ...e })),
        published: published ? { ...published } : null,
        elsewhere: posts.get(postId)?.elsewhere ?? null,
      };
    },
    async readyToPost(brandId, range) {
      const ready: ReadyCandidate[] = [];
      for (const p of posts.values()) {
        if (
          p.brandId !== brandId ||
          p.status !== 'scheduled' ||
          !p.manual ||
          !p.scheduledAt ||
          p.scheduledAt < range.from ||
          p.scheduledAt >= range.to ||
          !p.latestVersionId ||
          !p.latestApproved ||
          p.blockingReasons.length > 0
        ) {
          continue;
        }
        ready.push({
          postId: p.postId,
          brandId: p.brandId,
          platform: p.platform,
          format: p.format,
          status: p.status,
          scheduledAt: p.scheduledAt,
          versionId: p.latestVersionId,
          versionNumber: p.latestVersionNumber,
          topicTitle: p.topicTitle ?? null,
          text: p.text ?? '',
          elsewhere: p.elsewhere ?? null,
        });
      }
      return ready.sort(
        (a, b) =>
          a.scheduledAt.getTime() - b.scheduledAt.getTime() ||
          a.platform.localeCompare(b.platform) ||
          a.postId.localeCompare(b.postId),
      );
    },
  };
}

/** An in-memory ReminderStore for tests. */
export function createMemoryReminderStore(): ReminderStore & {
  rows: Map<
    string,
    { attempts: number; lastAttemptAt: Date; sentAt: Date | null; error: string | null }
  >;
} {
  const rows = new Map<
    string,
    { attempts: number; lastAttemptAt: Date; sentAt: Date | null; error: string | null }
  >();
  const key = (postId: string, at: Date) => `${postId}@${at.toISOString()}`;
  return {
    rows,
    async claim(postId, scheduledAt, { now, maxAttempts, retryAfterMs }) {
      const k = key(postId, scheduledAt);
      const row = rows.get(k);
      if (!row) {
        rows.set(k, { attempts: 1, lastAttemptAt: now, sentAt: null, error: null });
        return true;
      }
      if (
        row.sentAt ||
        row.attempts >= maxAttempts ||
        now.getTime() - row.lastAttemptAt.getTime() < retryAfterMs
      ) {
        return false;
      }
      row.attempts += 1;
      row.lastAttemptAt = now;
      return true;
    },
    async markSent(postId, scheduledAt, at) {
      const row = rows.get(key(postId, scheduledAt));
      if (row) row.sentAt = at;
    },
    async markFailed(postId, scheduledAt, error) {
      const row = rows.get(key(postId, scheduledAt));
      if (row) row.error = error;
    },
  };
}
