import { z } from 'zod';
import { platformSchema, postFormatSchema } from './domain.js';
import { signalSchema, topicSchema, weekStartSchema } from './records.js';

/**
 * The weekly planner's records and the HTTP shapes around them (docs/design.md §1, steps 2–3).
 * Shared by the server and the web app; plain data, no I/O.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const actor = z.string().trim().min(1, 'required');

// --- What the planner stores in topics.payload --------------------------------

/**
 * Why a proposed topic needs a closer look. Flags never hide a topic: the person deciding
 * sees them next to it.
 * - `unknown_signal_ids`: the model cited ids it was not given; they were dropped.
 * - `evergreen`: the topic cites no signal; the model marked it as timeless.
 * - `rule_violations`: the title or angle breaks a brand rule (see `ruleViolations`).
 * - `platform_not_for_audience`: a platform the audience is not on was dropped.
 */
export const topicFlagCodeSchema = z.enum([
  'unknown_signal_ids',
  'evergreen',
  'rule_violations',
  'platform_not_for_audience',
]);
export type TopicFlagCode = z.infer<typeof topicFlagCodeSchema>;

export const topicFlagSchema = z.object({ code: topicFlagCodeSchema, message: z.string() });
export type TopicFlag = z.infer<typeof topicFlagSchema>;

/** A brand-rule violation found in a topic's title or angle (core `checkRules`). */
export const topicRuleViolationSchema = z.object({
  field: z.enum(['title', 'angle']),
  kind: z.string(),
  rule: z.string(),
  message: z.string(),
  match: z.string().optional(),
});
export type TopicRuleViolation = z.infer<typeof topicRuleViolationSchema>;

/** `topics.payload` of a planned topic. Every field has a default, so `{}` reads too. */
export const plannedTopicPayloadSchema = z.object({
  angle: z.string().default(''),
  platforms: z.array(platformSchema).default([]),
  whyNow: z.string().default(''),
  evergreen: z.boolean().default(false),
  flags: z.array(topicFlagSchema).default([]),
  ruleViolations: z.array(topicRuleViolationSchema).default([]),
  planRunId: uuid.nullable().default(null),
  promptVersion: z.string().nullable().default(null),
});
export type PlannedTopicPayload = z.infer<typeof plannedTopicPayloadSchema>;

// --- Plan runs ------------------------------------------------------------------

/**
 * - `running`: the planner is working on it.
 * - `succeeded`: topics were stored (possibly fewer than proposed; see `rejectedTopics`).
 * - `refused`: the budget refused the model call (AI off, step off, over the cap); no call made.
 * - `failed`: the model or its output failed twice, or the step is not configured.
 */
export const planRunStatusSchema = z.enum(['running', 'succeeded', 'failed', 'refused']);
export type PlanRunStatus = z.infer<typeof planRunStatusSchema>;

export const planRunAttemptSchema = z.object({
  at: timestamp,
  /** Null when the attempt succeeded. */
  error: z.string().nullable(),
});
export type PlanRunAttempt = z.infer<typeof planRunAttemptSchema>;

export const planRunSchema = z.object({
  id: uuid,
  brandId: uuid,
  weekStart: isoDate,
  status: planRunStatusSchema,
  trigger: z.enum(['schedule', 'api']),
  force: z.boolean(),
  promptVersion: z.string(),
  /** `provider/model`, or null when the plan step has no model. */
  model: z.string().nullable(),
  /** Why the run was refused or failed. */
  reason: z.string().nullable(),
  attempts: z.array(planRunAttemptSchema),
  topicsCreated: z.number().int().nonnegative(),
  /** Proposed topics a forced run replaced. */
  topicsReplaced: z.number().int().nonnegative(),
  /** Topics the model proposed that were not stored, and why. */
  rejectedTopics: z.array(z.object({ title: z.string(), reason: z.string() })),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
});
export type PlanRun = z.infer<typeof planRunSchema>;

// --- HTTP shapes ------------------------------------------------------------------

export const brandInfoSchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  audiences: z.array(
    z.object({ id: z.string(), description: z.string(), platforms: z.array(platformSchema) }),
  ),
  /** The brand's time zone (IANA): the calendar shows and schedules in it. */
  timezone: z.string().optional(),
});
export type BrandInfo = z.infer<typeof brandInfoSchema>;

/** A signal as the topics page shows it next to the topics that cite it. */
export const signalRefSchema = signalSchema.pick({
  id: true,
  source: true,
  summary: true,
  sourceUrl: true,
  observedAt: true,
});
export type SignalRef = z.infer<typeof signalRefSchema>;

export const topicsResponseSchema = z.object({
  weekStart: isoDate,
  topics: z.array(topicSchema),
  /** Every signal the listed topics cite. */
  signals: z.array(signalRefSchema),
  /** The latest plan run for the week, if any. */
  latestRun: planRunSchema.nullable(),
});
export type TopicsResponse = z.infer<typeof topicsResponseSchema>;

export const topicDecisionBodySchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  decidedBy: actor,
  note: z.string().trim().min(1).nullish(),
});
export type TopicDecisionBody = z.input<typeof topicDecisionBodySchema>;

/** Edits a person can make to a proposed topic. */
export const updateTopicSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    angle: z.string().trim().min(1).max(1000),
    format: postFormatSchema,
    audience: z.string().trim().min(1).nullable(),
    plannedFor: isoDate.nullable(),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'nothing to change');
export type UpdateTopicInput = z.input<typeof updateTopicSchema>;

export const runPlanBodySchema = z
  .object({
    /** Defaults to next week. */
    weekStart: weekStartSchema.optional(),
    /** Replace the week's proposed topics. Approved and rejected topics are never touched. */
    force: z.boolean().default(false),
  })
  .strict();
export type RunPlanBody = z.input<typeof runPlanBodySchema>;

// --- Team notes ------------------------------------------------------------------

export const noteKindSchema = z.enum(['event', 'aggregate', 'content']);

export const newNoteSchema = z
  .object({
    text: z.string().trim().min(1).max(2000),
    /** When it happened; defaults to when the note is written. */
    observedAt: timestamp.optional(),
    kind: noteKindSchema.default('event'),
    url: z.string().url().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
    createdBy: actor,
  })
  .strict();
export type NewNoteInput = z.input<typeof newNoteSchema>;

export const teamNoteRecordSchema = z.object({
  id: uuid,
  brandId: uuid,
  text: z.string(),
  observedAt: timestamp,
  kind: noteKindSchema,
  url: z.string().nullable(),
  tags: z.array(z.string()),
  createdBy: z.string(),
  /** Set once the manual source turned the note into a signal. */
  signalId: uuid.nullable(),
  collectedAt: timestamp.nullable(),
  createdAt: timestamp,
});
export type TeamNoteRecord = z.infer<typeof teamNoteRecordSchema>;
