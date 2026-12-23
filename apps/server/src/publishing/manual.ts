import type {
  ManualPostingEvent,
  Publication,
  ReminderState,
  ToPostItem,
} from '@social-autopilot/core';
import {
  MANUAL_OVERDUE_AFTER_MINUTES,
  MANUAL_UNDO_WINDOW_MINUTES,
  markPostedBodySchema,
  notPostedBodySchema,
  undoPostedBodySchema,
} from '@social-autopilot/core';
import { StoreError } from '../store/errors.js';
import { checkPermalink } from './platformLinks.js';
import type { PostingState, PublicationStore } from './publicationStore.js';

/**
 * Posting by hand (issue #13): the rules, on top of a PublicationStore.
 *
 * - Only a post posted by hand: its publish mode or its platform's connection mode (migration
 *   0008) is `manual`. A post the API worker publishes is refused here.
 * - Mark as posted: only the post's latest version, approved, with no blocking check, of a post
 *   that is approved or scheduled. The permalink, when given, must be on the platform's own
 *   domain. The version's publication (the shared one of #12, mode `manual`) becomes
 *   `published`, and the database's trigger moves the post to `published`; the approval
 *   trigger of migration 0001 refuses an unapproved latest version there too.
 * - Undo: within MANUAL_UNDO_WINDOW_MINUTES of marking, with a reason. The publication goes
 *   back to `queued` and the trigger puts the post back to `scheduled` (or `approved` when it
 *   had no time). The database refuses an undo after the window (migration 0009).
 * - Not posted: with a reason, recorded as an event with no publication. The post goes back to
 *   `draft`, off the schedule, so a person looks at it again and approves it before it is
 *   scheduled again (see README, "Posting by hand").
 */

export interface ManualPostingDeps {
  store: PublicationStore;
  now?: () => Date;
}

const UNDO_MS = MANUAL_UNDO_WINDOW_MINUTES * 60_000;
const OVERDUE_MS = MANUAL_OVERDUE_AFTER_MINUTES * 60_000;
const LOOKBACK_MS = 14 * 86_400_000;

export function reminderState(scheduledAt: Date, now: Date): ReminderState {
  const late = now.getTime() - scheduledAt.getTime();
  if (late < 0) return 'upcoming';
  return late <= OVERDUE_MS ? 'due' : 'overdue';
}

export const undoUntil = (publication: Publication): Date | null =>
  publication.status === 'published' && publication.mode === 'manual' && publication.publishedAt
    ? new Date(Date.parse(publication.publishedAt) + UNDO_MS)
    : null;

const excerptOf = (text: string) => {
  const line =
    text
      .split('\n')
      .find((l) => l.trim() !== '')
      ?.trim() ?? '';
  return line.length > 140 ? `${line.slice(0, 137)}...` : line;
};

export interface ManualPosting {
  markPosted(postId: string, body: unknown): Promise<Publication>;
  undo(postId: string, body: unknown): Promise<Publication>;
  notPosted(postId: string, body: unknown): Promise<ManualPostingEvent>;
  history(postId: string): Promise<{ events: ManualPostingEvent[]; undoUntil: string | null }>;
  /** Overdue posts of the last 14 days, then the next `days` days, by time. */
  queue(brandId: string, days: number): Promise<{ now: Date; items: ToPostItem[] }>;
}

function requireManual(state: PostingState | null, postId: string): PostingState {
  if (!state) throw new StoreError('not_found', `post ${postId} not found`);
  if (!state.manual) {
    throw new StoreError(
      'conflict',
      `${state.platform} is published through its API for this brand; switch it to manual to post it by hand`,
    );
  }
  return state;
}

export function createManualPosting(deps: ManualPostingDeps): ManualPosting {
  const now = deps.now ?? (() => new Date());
  const { store } = deps;

  return {
    async markPosted(postId, raw) {
      const body = markPostedBodySchema.parse(raw ?? {});
      return store.withPost(postId, async (tx) => {
        const state = requireManual(await tx.state(), postId);
        let permalink: string | null = null;
        if (body.permalink) {
          const checked = checkPermalink(state.platform, body.permalink);
          if (!checked.ok) throw new StoreError('invalid', `permalink: ${checked.reason}`);
          permalink = checked.url;
        }
        if (state.status === 'published') {
          throw new StoreError('conflict', `post ${postId} is already marked as posted`);
        }
        if (state.status !== 'scheduled' && state.status !== 'approved') {
          throw new StoreError(
            'not_approved',
            `post ${postId} is ${state.status}; only an approved or scheduled post can be marked as posted`,
          );
        }
        if (state.latestVersionId !== body.versionId) {
          throw new StoreError(
            'conflict',
            `the version posted is not the latest (version ${state.latestVersionNumber}): post the latest approved version`,
          );
        }
        if (!state.latestApproved) {
          throw new StoreError(
            'not_approved',
            `version ${state.latestVersionNumber} is not approved`,
          );
        }
        if (state.blockingReasons.length > 0) {
          throw new StoreError(
            'blocked',
            `version ${state.latestVersionNumber} has blocking checks: ${state.blockingReasons.join('; ')}`,
          );
        }
        return tx.recordPosted({
          versionId: body.versionId,
          by: body.postedBy,
          permalink,
          at: now(),
        });
      });
    },

    async undo(postId, raw) {
      const body = undoPostedBodySchema.parse(raw ?? {});
      return store.withPost(postId, async (tx) => {
        const state = requireManual(await tx.state(), postId);
        const current = await tx.currentPublished();
        if (state.status !== 'published' || !current || current.mode !== 'manual') {
          throw new StoreError('conflict', `post ${postId} has no manual posting to undo`);
        }
        const until = undoUntil(current);
        const at = now();
        if (!until || at.getTime() > until.getTime()) {
          throw new StoreError(
            'conflict',
            `the undo window (${MANUAL_UNDO_WINDOW_MINUTES} minutes) has passed`,
          );
        }
        return tx.recordUndo(current.id, { by: body.by, reason: body.reason, at });
      });
    },

    async notPosted(postId, raw) {
      const body = notPostedBodySchema.parse(raw ?? {});
      return store.withPost(postId, async (tx) => {
        const state = requireManual(await tx.state(), postId);
        if (state.status !== 'scheduled' && state.status !== 'approved') {
          throw new StoreError(
            'conflict',
            `post ${postId} is ${state.status}; only an approved or scheduled post can be marked as not posted`,
          );
        }
        if (!state.latestVersionId)
          throw new StoreError('conflict', `post ${postId} has no version`);
        return tx.recordNotPosted({
          versionId: state.latestVersionId,
          by: body.by,
          reason: body.reason,
          at: now(),
        });
      });
    },

    async history(postId) {
      const { events, published } = await store.history(postId);
      const until = published ? undoUntil(published) : null;
      return {
        events,
        undoUntil: until && until.getTime() >= now().getTime() ? until.toISOString() : null,
      };
    },

    async queue(brandId, days) {
      const at = now();
      const candidates = await store.readyToPost(brandId, {
        from: new Date(at.getTime() - LOOKBACK_MS),
        to: new Date(at.getTime() + days * 86_400_000),
      });
      const items: ToPostItem[] = [];
      for (const c of candidates) {
        items.push({
          postId: c.postId,
          platform: c.platform,
          format: c.format,
          status: c.status,
          scheduledAt: c.scheduledAt.toISOString(),
          versionId: c.versionId,
          versionNumber: c.versionNumber,
          topicTitle: c.topicTitle,
          excerpt: excerptOf(c.text),
          state: reminderState(c.scheduledAt, at),
        });
      }
      items.sort(
        (a, b) =>
          Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt) ||
          a.platform.localeCompare(b.platform) ||
          a.postId.localeCompare(b.postId),
      );
      return { now: at, items };
    },
  };
}
