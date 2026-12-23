import { z } from 'zod';
import { platformSchema, postSummarySchema } from './domain.js';
import { draftCheckSchema, draftGenerationSchema, slideSchema } from './drafting.js';
import {
  approvalSchema,
  postContentSchema,
  postDetailSchema,
  scriptBeatSchema,
} from './records.js';
import { publicationSchema } from './publishing.js';
import { qualityCheckSchema, versionCheckSchema } from './review.js';

/**
 * The HTTP shapes of the calendar, the approval gate and editing (issue #11), shared by the
 * server and the web app.
 *
 * TODO(auth): `approvedBy`, `by` and `requestedBy` are names given in the request; there is no
 * authentication yet.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const actor = z.string().trim().min(1, 'required').max(200);

// --- Calendar ---------------------------------------------------------------------

/** The longest range one calendar request covers (a month view with its spill-over weeks). */
export const CALENDAR_MAX_DAYS = 62;

export const calendarQuerySchema = z
  .object({
    from: timestamp,
    to: timestamp,
    platform: platformSchema.optional(),
    brandId: uuid.optional(),
  })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), 'from must be before to')
  .refine(
    (q) => Date.parse(q.to) - Date.parse(q.from) <= CALENDAR_MAX_DAYS * 86_400_000,
    `at most ${CALENDAR_MAX_DAYS} days`,
  );
export type CalendarQuery = z.input<typeof calendarQuerySchema>;

/**
 * One post on the calendar. A scheduled (or published) post sits at its time; a post that is not
 * scheduled yet sits on its topic's planned day, at no time (`scheduledAt` null).
 */
export const calendarEntrySchema = z.object({
  post: postSummarySchema,
  topicTitle: z.string().nullable(),
  plannedFor: isoDate.nullable(),
  latestVersionId: uuid.nullable(),
  versionNumber: z.number().int().nonnegative(),
  /** The first line of the latest version. */
  excerpt: z.string(),
  qualityScore: z.number().int().min(0).max(100).nullable(),
  /** How many checks block approval of the latest version. */
  blockingCount: z.number().int().nonnegative(),
  /** The post's newest publication (issue #12): its status, link or error. */
  publication: publicationSchema
    .pick({ id: true, status: true, permalink: true, error: true, mode: true })
    .nullable()
    .default(null),
});
export type CalendarEntry = z.infer<typeof calendarEntrySchema>;

export const calendarResponseSchema = z.object({
  from: timestamp,
  to: timestamp,
  /** The brand's time zone: days and times are shown in it. */
  timezone: z.string(),
  entries: z.array(calendarEntrySchema),
});
export type CalendarResponse = z.infer<typeof calendarResponseSchema>;

// --- Approval ---------------------------------------------------------------------

export const approveBodySchema = z
  .object({
    /** The version approved; refused unless it is the post's latest. */
    versionId: uuid,
    approvedBy: actor,
    /**
     * The ids of the figure and quote checks the person checked ("I checked this figure"),
     * e.g. `draft:3`. Recorded with who and when, for this version only.
     */
    acknowledgements: z
      .array(z.string().regex(/^draft:\d+$/))
      .max(200)
      .default([]),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type ApproveBody = z.input<typeof approveBodySchema>;

export const rejectBodySchema = z
  .object({
    versionId: uuid,
    /** Why: the next draft and the planner read it. */
    note: z.string().trim().min(1).max(2000),
    by: actor,
  })
  .strict();
export type RejectBody = z.input<typeof rejectBodySchema>;

export const scheduleBodySchema = z.object({ at: timestamp }).strict();
export type ScheduleBody = z.input<typeof scheduleBodySchema>;

export const unscheduleBodySchema = z.object({ by: actor.optional() }).strict();

export const approvalResponseSchema = z.object({
  approval: approvalSchema,
  post: postDetailSchema,
});
export type ApprovalResponse = z.infer<typeof approvalResponseSchema>;

/** The body of a 409 when approval is refused: the checks that block it. */
export const blockedResponseSchema = z.object({
  error: z.string(),
  code: z.literal('blocked'),
  blocking: z.array(versionCheckSchema),
});
export type BlockedResponse = z.infer<typeof blockedResponseSchema>;

// --- Editing by hand --------------------------------------------------------------

/**
 * What a person can change by hand: the words. The media plan stays (photos are swapped with
 * `POST /posts/:id/media`). A thread replaces the text with its posts joined.
 */
export const editableContentSchema = z
  .object({
    text: z.string().max(70_000).optional(),
    title: z.string().max(1000).optional(),
    thread: z.array(z.string().max(25_000)).min(2).max(25).optional(),
    slides: z.array(slideSchema).min(1).max(20).optional(),
    overlay: z.record(z.string(), z.string().max(2000)).optional(),
    script: z.array(scriptBeatSchema).min(1).max(40).optional(),
    /** An empty string removes the first comment. */
    firstComment: z.string().max(5000).optional(),
  })
  .strict()
  .refine((c) => Object.keys(c).length > 0, 'nothing to change');
export type EditableContent = z.input<typeof editableContentSchema>;

export const editContentBodySchema = z
  .object({
    /** The version the edit was made on; 409 when it is not the latest any more. */
    baseVersionId: uuid,
    content: editableContentSchema,
    by: actor,
  })
  .strict();
export type EditContentBody = z.input<typeof editContentBodySchema>;

// --- Edit by instruction: proposals ---------------------------------------------------

export const proposalStatusSchema = z.enum(['proposed', 'accepted', 'discarded']);
export type ProposalStatus = z.infer<typeof proposalStatusSchema>;

export const proposalSchema = z.object({
  id: uuid,
  postId: uuid,
  baseVersionId: uuid,
  baseVersionNumber: z.number().int().positive(),
  instruction: z.string(),
  requestedBy: z.string(),
  status: proposalStatusSchema,
  content: postContentSchema,
  templateId: z.string().nullable(),
  checks: z.array(draftCheckSchema),
  quality: z.array(qualityCheckSchema),
  generation: draftGenerationSchema.nullable(),
  /** The version written when it was accepted. */
  acceptedVersionId: uuid.nullable(),
  decidedBy: z.string().nullable(),
  decidedAt: timestamp.nullable(),
  createdAt: timestamp,
  /** The post has a newer version than the one this proposal was made on: it can't be accepted. */
  stale: z.boolean(),
});
export type Proposal = z.infer<typeof proposalSchema>;

export const proposalRequestBodySchema = z
  .object({
    /** What to change, in plain words ("make the hook shorter"). */
    instruction: z.string().trim().min(1).max(1000),
    by: actor,
  })
  .strict();
export type ProposalRequestBody = z.input<typeof proposalRequestBodySchema>;

export const proposalDecisionBodySchema = z.object({ by: actor }).strict();
export type ProposalDecisionBody = z.input<typeof proposalDecisionBodySchema>;

/** `POST /posts/:id/proposals`: the proposal, or why the model gave none (budget, failure). */
export const proposalResponseSchema = z.object({
  status: z.enum(['proposed', 'refused', 'failed']),
  proposal: proposalSchema.nullable(),
  reason: z.string().nullable(),
});
export type ProposalResponse = z.infer<typeof proposalResponseSchema>;

export const proposalListResponseSchema = z.object({ proposals: z.array(proposalSchema) });
export type ProposalListResponse = z.infer<typeof proposalListResponseSchema>;

export const proposalAcceptResponseSchema = z.object({
  proposal: proposalSchema,
  post: postDetailSchema,
});
export type ProposalAcceptResponse = z.infer<typeof proposalAcceptResponseSchema>;
