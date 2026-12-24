import { z } from 'zod';
import {
  approvalDecisionSchema,
  platformSchema,
  postFormatSchema,
  postStatusSchema,
  publishModeSchema,
  topicStatusSchema,
} from './domain.js';
import {
  draftCheckSchema,
  draftGenerationSchema,
  mediaPlanSchema,
  musicSuggestionSchema,
  slideSchema,
} from './drafting.js';
import { publicationSchema } from './publishing.js';
import { combinedCheckSchema, renderSetSchema } from './rendering.js';
import { qualityCheckSchema, versionReviewSchema } from './review.js';
import { isWeekStart } from './week.js';

/**
 * The records of the weekly loop (docs/design.md §1) and the inputs that write them.
 * Records are what the server returns; inputs are what it accepts. Both are plain data.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
/** A calendar date, `YYYY-MM-DD`. */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
/** A Monday, `YYYY-MM-DD`: weeks start on Monday 00:00 UTC. */
export const weekStartSchema = isoDate.refine(isWeekStart, 'week_start must be a Monday');
/** Who did something: a person's name or email, or an automated step such as `planner`. */
const actor = z.string().trim().min(1, 'required');

// --- Signals -----------------------------------------------------------------

export const signalSchema = z.object({
  id: uuid,
  brandId: uuid,
  source: z.string(),
  externalKey: z.string().nullable(),
  summary: z.string(),
  sourceUrl: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  observedAt: timestamp,
  createdAt: timestamp,
});
export type Signal = z.infer<typeof signalSchema>;

export const newSignalSchema = z.object({
  brandId: uuid,
  /** The connector that produced it: `repository`, `news`, `competitors`, `manual`… */
  source: z.string().trim().min(1),
  /**
   * The source's own id for the item (a PR number, an article URL). With it, collecting
   * the same item twice stores it once.
   */
  externalKey: z.string().trim().min(1).nullish(),
  summary: z.string().trim().min(1),
  sourceUrl: z.string().url().nullish(),
  payload: z.record(z.string(), z.unknown()).default({}),
  observedAt: timestamp,
});
export type NewSignal = z.input<typeof newSignalSchema>;

// --- Topics ------------------------------------------------------------------

export const topicSchema = z.object({
  id: uuid,
  brandId: uuid,
  weekStart: isoDate,
  title: z.string(),
  format: postFormatSchema,
  audience: z.string().nullable(),
  plannedFor: isoDate.nullable(),
  status: topicStatusSchema,
  signalIds: z.array(uuid),
  decidedBy: z.string().nullable(),
  decidedAt: timestamp.nullable(),
  decisionNote: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: timestamp,
});
export type Topic = z.infer<typeof topicSchema>;

export const proposeTopicSchema = z.object({
  brandId: uuid,
  weekStart: weekStartSchema,
  title: z.string().trim().min(1),
  format: postFormatSchema,
  audience: z.string().trim().min(1).nullish(),
  plannedFor: isoDate.nullish(),
  /** The signals the topic came from; they must belong to the same brand. */
  signalIds: z.array(uuid).default([]),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type ProposeTopicInput = z.input<typeof proposeTopicSchema>;

export const decideTopicSchema = z.object({
  topicId: uuid,
  decision: z.enum(['approved', 'rejected']),
  decidedBy: actor,
  note: z.string().trim().min(1).nullish(),
});
export type DecideTopicInput = z.input<typeof decideTopicSchema>;

// --- Posts and versions ------------------------------------------------------

export const mediaRefSchema = z.object({
  kind: z.enum(['image', 'video']),
  /** Where the rendered file is stored (a path or URL in the deployment's storage). */
  ref: z.string().min(1),
  alt: z.string().nullish(),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

/** One beat of a short video's script: the spoken line and the few words shown on screen. */
export const scriptBeatSchema = z.object({
  /** What is said (the voice reads it; it is burned in as captions). */
  say: z.string(),
  /** Up to six words shown big for the beat; the first beat's is the hook card. */
  onScreen: z.string().nullable().default(null),
});
export type ScriptBeat = z.infer<typeof scriptBeatSchema>;

/**
 * What a version says on its post's platform. `text` is the whole text as posted (hashtags
 * included; an X thread's posts separated by a line holding only `---`); the optional parts
 * repeat its structure for the people reviewing it and for rendering.
 */
export const postContentSchema = z.object({
  text: z.string(),
  /**
   * Kept for compatibility and always empty: rendered files are stored with the version's
   * render sets (issue #9), because a version is immutable and its renders come later.
   */
  media: z.array(mediaRefSchema).default([]),
  /** YouTube: the video title. */
  title: z.string().optional(),
  /** X: the posts of a thread, in order. */
  thread: z.array(z.string()).optional(),
  /** Carousels: the copy of each slide. */
  slides: z.array(slideSchema).optional(),
  hashtags: z.array(z.string()).optional(),
  /**
   * A comment to add under the post once it is up (LinkedIn, TikTok, Instagram, Facebook), when
   * the draft has one. It gets the same brand, placeholder and fact checks as the text.
   */
  firstComment: z.string().optional(),
  /** The template and where each picture will come from. */
  mediaPlan: mediaPlanSchema.optional(),
  /** The words drawn on the picture, by the template's text slot id (image and video templates). */
  overlay: z.record(z.string(), z.string()).optional(),
  /** Videos: the script, one beat per spoken line. */
  script: z.array(scriptBeatSchema).optional(),
  /** Videos (Reels, Shorts, TikTok): the music to pick in the platform's sound picker. */
  music: musicSuggestionSchema.optional(),
});
export type PostContent = z.infer<typeof postContentSchema>;

export const approvalSchema = z.object({
  id: uuid,
  postId: uuid,
  postVersionId: uuid,
  approver: z.string(),
  decision: approvalDecisionSchema,
  note: z.string().nullable(),
  createdAt: timestamp,
});
export type Approval = z.infer<typeof approvalSchema>;

export const postVersionSchema = z.object({
  id: uuid,
  postId: uuid,
  versionNumber: z.number().int().positive(),
  content: postContentSchema,
  /** A layout from the brand kit's `templates/`, by id. */
  templateId: z.string().nullable(),
  createdBy: z.string(),
  /** The plain-language instruction that produced this version ("make the hook shorter"). */
  instruction: z.string().nullable(),
  /** The deterministic checks run when the version was written. */
  checks: z.array(draftCheckSchema).default([]),
  /** The deterministic quality checks run when the version was written (issue #10). */
  quality: z.array(qualityCheckSchema).default([]),
  /** How the drafter produced it; null for a version written by a person. */
  generation: draftGenerationSchema.nullable().default(null),
  createdAt: timestamp,
});
export type PostVersion = z.infer<typeof postVersionSchema>;

export const postSchema = z.object({
  id: uuid,
  brandId: uuid,
  topicId: uuid.nullable(),
  platform: platformSchema,
  format: postFormatSchema,
  status: postStatusSchema,
  publishMode: publishModeSchema,
  scheduledAt: timestamp.nullable(),
  publishedAt: timestamp.nullable(),
  externalId: z.string().nullable(),
  createdAt: timestamp,
});
export type Post = z.infer<typeof postSchema>;

/**
 * A post with everything needed to audit it: versions, who approved what, its signals, and its
 * render sets (newest first).
 */
/** A post's schedule in the platform's own tool (issue #46): posted by hand, at that time. */
export const scheduledElsewhereSchema = z.object({
  versionId: uuid,
  /** When it goes up on the platform. */
  scheduledFor: z.string().datetime({ offset: true }),
  by: z.string(),
  /** When it was marked. */
  markedAt: z.string().datetime({ offset: true }),
});
export type ScheduledElsewhere = z.infer<typeof scheduledElsewhereSchema>;

export const postDetailSchema = postSchema.extend({
  versions: z.array(
    postVersionSchema.extend({
      approvals: z.array(approvalSchema),
      /** What rendering this version cost (generated media and voice), from the cost log, USD. */
      renderCostUsd: z.number().nonnegative().default(0),
      /** The drafting checks plus those of the version's latest finished render. */
      allChecks: z.array(combinedCheckSchema).default([]),
      /** Every check, which block approval, and the quality score (issue #10). */
      review: versionReviewSchema.nullable().default(null),
    }),
  ),
  signalIds: z.array(uuid),
  renders: z.array(renderSetSchema).default([]),
  /** Every attempt to publish it, newest first (issue #12). */
  publications: z.array(publicationSchema).default([]),
  /** Scheduled in the platform's own tool, when it is (issue #46). */
  scheduledElsewhere: scheduledElsewhereSchema.nullable().default(null),
});
export type PostDetail = z.infer<typeof postDetailSchema>;

const versionFields = {
  content: postContentSchema,
  templateId: z.string().trim().min(1).nullish(),
  createdBy: actor,
  instruction: z.string().trim().min(1).nullish(),
  checks: z.array(draftCheckSchema).default([]),
  quality: z.array(qualityCheckSchema).default([]),
  generation: draftGenerationSchema.nullish(),
};

export const createPostSchema = z.object({
  topicId: uuid,
  platform: platformSchema,
  /** Defaults to the topic's format. */
  format: postFormatSchema.optional(),
  publishMode: publishModeSchema.default('manual'),
  ...versionFields,
});
export type CreatePostInput = z.input<typeof createPostSchema>;

export const addVersionSchema = z.object({
  postId: uuid,
  ...versionFields,
  /** The version the change was made on: refused (conflict) when it is not the latest any more. */
  baseVersionId: uuid.optional(),
});
export type AddVersionInput = z.input<typeof addVersionSchema>;

export const reviewVersionSchema = z.object({
  postVersionId: uuid,
  approver: actor,
  note: z.string().trim().min(1).nullish(),
  /**
   * Approval only: the figure and quote checks the approver checked (`draft:<index>`), recorded
   * with who and when for this version.
   */
  acknowledgements: z.array(z.string().regex(/^draft:\d+$/)).default([]),
});
export type ReviewVersionInput = z.input<typeof reviewVersionSchema>;

export const schedulePostSchema = z.object({ postId: uuid, scheduledAt: timestamp });
export type SchedulePostInput = z.input<typeof schedulePostSchema>;

// --- Costs -------------------------------------------------------------------

/** The steps that spend money; each can be switched off on its own. */
export const costStepSchema = z.enum(['collect', 'plan', 'draft', 'check', 'render']);
export type CostStep = z.infer<typeof costStepSchema>;

export const costEntrySchema = z.object({
  id: uuid,
  brandId: uuid,
  step: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  units: z.number().nonnegative(),
  unit: z.string(),
  usd: z.number().nonnegative(),
  postId: uuid.nullable(),
  /** The version a render cost was spent on. */
  postVersionId: uuid.nullable().default(null),
  topicId: uuid.nullable(),
  createdAt: timestamp,
});
export type CostEntry = z.infer<typeof costEntrySchema>;

export const recordCostSchema = z.object({
  brandId: uuid,
  step: costStepSchema,
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).nullish(),
  units: z.number().nonnegative(),
  /** What `units` counts: `tokens`, `images`, `seconds`, `requests`… */
  unit: z.string().trim().min(1).default('tokens'),
  usd: z.number().nonnegative(),
  postId: uuid.nullish(),
  postVersionId: uuid.nullish(),
  topicId: uuid.nullish(),
  /** The reservation this call was made under; recording the cost settles it. */
  reservationId: uuid.nullish(),
  /** When the call happened; defaults to now. */
  occurredAt: timestamp.optional(),
});
export type RecordCostInput = z.input<typeof recordCostSchema>;

export const budgetStatusSchema = z.object({
  brandId: uuid,
  weekStart: isoDate,
  /** False when AI_ENABLED is off: every paid call is refused. */
  enabled: z.boolean(),
  disabledSteps: z.array(costStepSchema),
  capUsd: z.number().nonnegative(),
  spentUsd: z.number().nonnegative(),
  /** Held by calls in flight that have not recorded their cost yet. */
  reservedUsd: z.number().nonnegative(),
  remainingUsd: z.number().nonnegative(),
});
export type BudgetStatus = z.infer<typeof budgetStatusSchema>;
