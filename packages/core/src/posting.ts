import { z } from 'zod';
import { platformSchema, postFormatSchema, postStatusSchema } from './domain.js';
import { musicSuggestionSchema } from './drafting.js';
import { publicationSchema } from './publishing.js';
import { postDetailSchema, scheduledElsewhereSchema } from './records.js';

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
/**
 * - `scheduled`: scheduled in the platform's own tool for `scheduledFor` (issue #46); no
 *   publication; the post stays scheduled at that time until it is confirmed as posted;
 * - `unscheduled`: that schedule undone within MANUAL_UNDO_WINDOW_MINUTES, with a reason.
 */
export const manualPostingEventKindSchema = z.enum([
  'posted',
  'undone',
  'not_posted',
  'scheduled',
  'unscheduled',
]);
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
  /** `scheduled` events: the time set in the platform's own tool. */
  scheduledFor: timestamp.nullable().default(null),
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

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');

/** How far ahead a schedule elsewhere may be (no platform documents more than 3 months). */
export const SCHEDULED_ELSEWHERE_MAX_DAYS = 120;

/**
 * "Mark as scheduled" (issue #46): the post is scheduled in the platform's own tool, at the
 * date and time the person set there, read in the brand's time zone.
 */
export const markScheduledBodySchema = z
  .object({
    /** The version scheduled: it must be the post's latest version, and approved. */
    versionId: uuid,
    scheduledBy: actor,
    date: localDate,
    time: localTime,
  })
  .strict();
export type MarkScheduledBody = z.input<typeof markScheduledBodySchema>;

export const undoScheduledBodySchema = z.object({ by: actor, reason }).strict();
export type UndoScheduledBody = z.input<typeof undoScheduledBodySchema>;

export const scheduledElsewhereResponseSchema = z.object({
  event: manualPostingEventSchema,
  post: postDetailSchema,
});
export type ScheduledElsewhereResponse = z.infer<typeof scheduledElsewhereResponseSchema>;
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
  /** Until when its schedule elsewhere can be undone; null when it cannot. */
  scheduleUndoUntil: timestamp.nullable().default(null),
});
export type PostingHistoryResponse = z.infer<typeof postingHistoryResponseSchema>;

// --- The queue -----------------------------------------------------------------------------

/**
 * - `upcoming`: its time has not come.
 * - `due`: its time came within the last hour: post it now (the reminder fires).
 * - `overdue`: its time passed more than an hour ago and nobody marked it.
 * - `scheduled_elsewhere`: scheduled in the platform's own tool; its time has not come.
 * - `to_confirm`: scheduled in the platform's own tool and its time came: check it is up and
 *   mark it as posted with its link.
 */
export const reminderStateSchema = z.enum([
  'upcoming',
  'due',
  'overdue',
  'scheduled_elsewhere',
  'to_confirm',
]);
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
  scheduledElsewhere: scheduledElsewhereSchema.nullable().default(null),
});
export type ToPostItem = z.infer<typeof toPostItemSchema>;

export const toPostQuerySchema = z.object({
  /** How many days ahead to list; overdue posts of the last 14 days are always listed. */
  days: z.coerce.number().int().min(1).max(62).default(14),
});

/** "Download all for this week": the Monday of the week, in the brand's time zone. */
export const weekArchiveQuerySchema = z.object({ weekStart: localDate });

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
  /**
   * "Open in <platform>": the platform's own page (see PLATFORM_PAGES on the server, each
   * address with the page that documents it), the text copied to the clipboard on the way
   * (`copyId`, one of `copy`), and whether the address carries that text already (X only).
   */
  open: z.object({
    label: z.string(),
    url: z.string(),
    source: z.string(),
    copyId: z.string().nullable(),
    prefilled: z.boolean(),
    note: z.string().nullable(),
  }),
  /** Whether "Mark as scheduled" is offered (the same rules as marking as posted). */
  canSchedule: z.boolean().default(false),
  scheduledElsewhere: scheduledElsewhereSchema.nullable().default(null),
  /** The domains a permalink may be on. */
  permalinkDomains: z.array(z.string()),
  /** Videos: the music to pick in the platform's sound picker, when the draft suggests one. */
  music: musicSuggestionSchema.nullable().default(null),
  /** Said with the music: which sounds a business account sees on this platform. */
  musicNote: z.string().nullable().default(null),
});
export type PostingKit = z.infer<typeof postingKitSchema>;
