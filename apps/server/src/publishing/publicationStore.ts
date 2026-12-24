import type {
  ManualPostingEvent,
  Platform,
  PostFormat,
  PostStatus,
  Publication,
} from '@social-autopilot/core';

/**
 * Where manual posting keeps its records, behind one small interface so the rules in manual.ts
 * do not depend on the tables. The database one (pgPublicationStore.ts) writes the shared
 * `publications` table of migration 0008 with mode `manual` and the events of migration 0009;
 * an in-memory double (memoryPublicationStore.ts) runs the same rules in tests, and plays the
 * part of the triggers (the post follows its publication).
 */

/** What the posting rules need to know about a post, read under its lock. */
export interface PostingState {
  postId: string;
  brandId: string;
  platform: Platform;
  format: PostFormat;
  status: PostStatus;
  scheduledAt: Date | null;
  publishedAt: Date | null;
  /**
   * Posted by hand: the post's publish mode or its platform's connection mode (migration 0008)
   * is `manual`. The complement of what the API worker picks, pauses aside.
   */
  manual: boolean;
  latestVersionId: string | null;
  latestVersionNumber: number;
  /** The latest version has an `approved` decision. */
  latestApproved: boolean;
  /** version_blocking_reasons() of the latest version (migration 0007); empty when clear. */
  blockingReasons: string[];
  /** Its schedule in the platform's own tool (migration 0011), if any. */
  elsewhere: ElsewhereState | null;
}

export interface ElsewhereState {
  versionId: string;
  scheduledFor: Date;
  by: string;
  markedAt: Date;
  /** The post's time before it was scheduled elsewhere; null when it had none. */
  previousAt: Date | null;
}

export interface ScheduledInput {
  versionId: string;
  by: string;
  scheduledFor: Date;
  at: Date;
}

export interface PostedInput {
  versionId: string;
  by: string;
  permalink: string | null;
  at: Date;
}

export interface ReasonInput {
  by: string;
  reason: string;
  at: Date;
}

/** The writes of one post, inside one transaction that holds the post's lock. */
export interface PublicationTx {
  /** The post, locked until the transaction ends; null when there is none. */
  state(): Promise<PostingState | null>;
  /** The post's publication that is `published`, if any. */
  currentPublished(): Promise<Publication | null>;
  /**
   * The version's publication becomes `published` (mode manual) with a `posted` event; the post
   * becomes published (by the database's trigger, not by this call).
   */
  recordPosted(input: PostedInput): Promise<Publication>;
  /**
   * An `undone` event, then the publication back to `queued`; the post goes back to scheduled
   * (or approved) by the trigger. The database refuses it after the undo window.
   */
  recordUndo(publicationId: string, input: ReasonInput): Promise<Publication>;
  /**
   * A `not_posted` event; the post back to draft, off the schedule. No publication. A schedule
   * elsewhere goes with it.
   */
  recordNotPosted(input: ReasonInput & { versionId: string }): Promise<ManualPostingEvent>;
  /**
   * A `scheduled` event and the post's schedule elsewhere; the post becomes scheduled at that
   * time. The database refuses it for anything but the approved, clear latest version.
   */
  recordScheduled(input: ScheduledInput): Promise<ManualPostingEvent>;
  /**
   * An `unscheduled` event; the schedule elsewhere goes and the post goes back to its earlier
   * time (or approved with none). The database refuses it after the undo window.
   */
  recordUnscheduled(input: ReasonInput): Promise<ManualPostingEvent>;
}

/** A scheduled post whose latest version is approved and clear, for the queue. */
export interface ReadyCandidate {
  postId: string;
  brandId: string;
  platform: Platform;
  format: PostFormat;
  status: PostStatus;
  scheduledAt: Date;
  versionId: string;
  versionNumber: number;
  topicTitle: string | null;
  /** The latest version's text (the first post of a thread). */
  text: string;
  elsewhere: ElsewhereState | null;
}

export interface PublicationStore {
  /** Runs `fn` in one transaction with the post locked. */
  withPost<T>(postId: string, fn: (tx: PublicationTx) => Promise<T>): Promise<T>;
  /** The post's manual posting events, newest first, and its publication that is published. */
  history(postId: string): Promise<{
    events: ManualPostingEvent[];
    published: Publication | null;
    elsewhere: ElsewhereState | null;
  }>;
  /**
   * The brand's `scheduled` posts posted by hand with a time in [from, to), whose latest
   * version is approved and has no blocking check, by time then platform.
   */
  readyToPost(brandId: string, range: { from: Date; to: Date }): Promise<ReadyCandidate[]>;
}

/** Remembers which reminders went out, so each post and time is reminded once. */
export interface ReminderStore {
  /**
   * Claims the reminder of a post at its scheduled time: true when this caller should send it
   * now (never sent, fewer than `maxAttempts` tries, the last one at least `retryAfterMs` ago).
   */
  claim(
    postId: string,
    scheduledAt: Date,
    options: { now: Date; maxAttempts: number; retryAfterMs: number },
  ): Promise<boolean>;
  markSent(postId: string, scheduledAt: Date, at: Date): Promise<void>;
  markFailed(postId: string, scheduledAt: Date, error: string): Promise<void>;
}
