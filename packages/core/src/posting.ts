import { z } from 'zod';
import { platformSchema, postFormatSchema, postStatusSchema } from './domain.js';
import { musicSuggestionSchema } from './drafting.js';
import { publicationSchema } from './publishing.js';
import { postDetailSchema } from './records.js';

/**
 * Posting by hand (issue #13): the "ready to post" queue, the kit a person posts from (files,
 * text to copy, tips, the platform's own compose page), and the record that it was posted, not
 * posted, or undone. Shared by the server and the web app. Plain data, no I/O.
 *
 * TODO(auth): `postedBy` and `by` are names given in the request; there is no authentication yet.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const actor = z.string().trim().min(1, 'required').max(200);
const reason = z.string().trim().min(1, 'a reason is required').max(1000);

/** How long after "Mark as posted" a person can still undo it. */
export const MANUAL_UNDO_WINDOW_MINUTES = 10;
/** A post whose time passed this long ago without being marked is overdue. */
export const MANUAL_OVERDUE_AFTER_MINUTES = 60;

// --- What a person did ----------------------------------------------------------------

/**
 * A person's record of posting by hand, in the order they happened. The publication itself is
 * the shared one of issue #12 (`publicationSchema` in publishing.ts, mode `manual`); these
 * events keep what it cannot: who undid a posting and why, and why a post was not posted.
 * - `posted`: marked as posted (the publication became `published`);
 * - `undone`: within MANUAL_UNDO_WINDOW_MINUTES, with a reason (the publication went back to
 *   `queued`, the post back to `scheduled`);
 * - `not_posted`: with a reason; no publication; the post went back to `draft`.
 */
export const manualPostingEventKindSchema = z.enum(['posted', 'undone', 'not_posted']);
export type ManualPostingEventKind = z.infer<typeof manualPostingEventKindSchema>;

export const manualPostingEventSchema = z.object({
  id: uuid,
  postId: uuid,
  postVersionId: uuid,
  publicationId: uuid.nullable(),
  kind: manualPostingEventKindSchema,
  by: z.string(),
  reason: z.string().nullable(),
  permalink: z.string().nullable(),
  at: timestamp,
});
export type ManualPostingEvent = z.infer<typeof manualPostingEventSchema>;

export const markPostedBodySchema = z
  .object({
    /** The version that was posted: it must be the post's latest version, and approved. */
    versionId: uuid,
    postedBy: actor,
    /** The post's address on the platform; it must be on that platform's own domain. */
    permalink: z.string().trim().max(2048).optional(),
  })
  .strict();
export type MarkPostedBody = z.input<typeof markPostedBodySchema>;

export const undoPostedBodySchema = z.object({ by: actor, reason }).strict();
export type UndoPostedBody = z.input<typeof undoPostedBodySchema>;

export const notPostedBodySchema = z.object({ by: actor, reason }).strict();
export type NotPostedBody = z.input<typeof notPostedBodySchema>;

export const publicationResponseSchema = z.object({
  publication: publicationSchema,
  post: postDetailSchema,
});
export type PublicationResponse = z.infer<typeof publicationResponseSchema>;

export const notPostedResponseSchema = z.object({
  event: manualPostingEventSchema,
  post: postDetailSchema,
});
export type NotPostedResponse = z.infer<typeof notPostedResponseSchema>;

export const postingHistoryResponseSchema = z.object({
  events: z.array(manualPostingEventSchema),
  /** Until when the post's manual posting can be undone; null when it cannot. */
  undoUntil: timestamp.nullable(),
});
export type PostingHistoryResponse = z.infer<typeof postingHistoryResponseSchema>;

// --- The queue -----------------------------------------------------------------------------

/**
 * - `upcoming`: its time has not come.
 * - `due`: its time came within the last hour: post it now (the reminder fires).
 * - `overdue`: its time passed more than an hour ago and nobody marked it.
 */
export const reminderStateSchema = z.enum(['upcoming', 'due', 'overdue']);
export type ReminderState = z.infer<typeof reminderStateSchema>;

export const toPostItemSchema = z.object({
  postId: uuid,
  platform: platformSchema,
  format: postFormatSchema,
  status: postStatusSchema,
  scheduledAt: timestamp,
  versionId: uuid,
  versionNumber: z.number().int().positive(),
  topicTitle: z.string().nullable(),
  excerpt: z.string(),
  state: reminderStateSchema,
});
export type ToPostItem = z.infer<typeof toPostItemSchema>;

export const toPostQuerySchema = z.object({
  /** How many days ahead to list; overdue posts of the last 14 days are always listed. */
  days: z.coerce.number().int().min(1).max(62).default(14),
});

export const toPostResponseSchema = z.object({
  now: timestamp,
  timezone: z.string(),
  items: z.array(toPostItemSchema),
});
export type ToPostResponse = z.infer<typeof toPostResponseSchema>;

// --- The kit ---------------------------------------------------------------------------------

export const kitFileSchema = z.object({
  fileId: uuid,
  /** The download name: platform, date, post and slide number; safe characters only. */
  name: z.string(),
  kind: z.enum(['image', 'video']),
  mime: z.string(),
  index: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
});
export type KitFile = z.infer<typeof kitFileSchema>;

/** One thing to copy, with its own copy button. */
export const kitCopySchema = z.object({
  id: z.string(),
  label: z.string(),
  text: z.string(),
  /** X threads: this part's position, from 1. */
  part: z.object({ n: z.number().int().positive(), of: z.number().int().positive() }).optional(),
});
export type KitCopy = z.infer<typeof kitCopySchema>;

export const postingKitSchema = z.object({
  postId: uuid,
  versionId: uuid,
  versionNumber: z.number().int().positive(),
  platform: platformSchema,
  format: postFormatSchema,
  status: postStatusSchema,
  scheduledAt: timestamp.nullable(),
  /** Whether this version can be marked as posted now, and why not. */
  ready: z.boolean(),
  notReadyReason: z.string().nullable(),
  files: z.array(kitFileSchema),
  /** A zip of every file, when there is more than one. */
  archiveName: z.string().nullable(),
  copy: z.array(kitCopySchema),
  tips: z.array(z.string()),
  /** The platform's own page to post from, where its documentation names one. */
  compose: z.object({ label: z.string(), url: z.string(), source: z.string() }).nullable(),
  /** The domains a permalink may be on. */
  permalinkDomains: z.array(z.string()),
  /** Videos: the music to pick in the platform's sound picker, when the draft suggests one. */
  music: musicSuggestionSchema.nullable().default(null),
});
export type PostingKit = z.infer<typeof postingKitSchema>;
