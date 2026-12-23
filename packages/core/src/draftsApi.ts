import { z } from 'zod';
import { draftRunSchema } from './drafting.js';
import { signalRefSchema } from './planning.js';
import { postDetailSchema, topicSchema } from './records.js';

/** The HTTP shapes of drafting (issue #8), shared by the server and the web app. */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const actor = z.string().trim().min(1, 'required');

/** An approved topic with its platform drafts and its latest draft run. */
export const draftTopicSchema = z.object({
  topic: topicSchema,
  posts: z.array(postDetailSchema),
  latestRun: draftRunSchema.nullable(),
});
export type DraftTopic = z.infer<typeof draftTopicSchema>;

/** `GET /posts?weekStart=`: the week's approved topics and their drafts. */
export const draftsResponseSchema = z.object({
  weekStart: isoDate,
  topics: z.array(draftTopicSchema),
  /** Every signal the listed topics cite. */
  signals: z.array(signalRefSchema),
});
export type DraftsResponse = z.infer<typeof draftsResponseSchema>;

export const redraftBodySchema = z
  .object({
    /** What to change, in plain words ("make the hook shorter"). Stored on the new version. */
    instruction: z.string().trim().min(1).max(1000),
    /** Who asked for it. */
    requestedBy: actor,
  })
  .strict();
export type RedraftBody = z.input<typeof redraftBodySchema>;

export const draftRunResponseSchema = z.object({ run: draftRunSchema });
export type DraftRunResponse = z.infer<typeof draftRunResponseSchema>;

export const redraftResponseSchema = z.object({
  run: draftRunSchema,
  /** The post with its new version; null when the run was refused or failed. */
  post: postDetailSchema.nullable(),
});
export type RedraftResponse = z.infer<typeof redraftResponseSchema>;
