import { z } from 'zod';

/**
 * Domain vocabulary shared by the server, the worker and the web app.
 * The database migrations keep their own copies of these lists on purpose:
 * a migration is frozen once it ships, the domain types are not.
 */

export const platformSchema = z.enum([
  'instagram',
  'facebook',
  'x',
  'youtube',
  'linkedin',
  'tiktok',
]);
export type Platform = z.infer<typeof platformSchema>;

export const postFormatSchema = z.enum(['image', 'carousel', 'video', 'text']);
export type PostFormat = z.infer<typeof postFormatSchema>;

export const topicStatusSchema = z.enum(['proposed', 'approved', 'rejected', 'drafted']);
export type TopicStatus = z.infer<typeof topicStatusSchema>;

/**
 * `draft` → (approval row for the latest version) → `approved` → `scheduled` → `published`.
 * Editing a post creates a new version and sends it back to `draft`.
 */
export const postStatusSchema = z.enum([
  'draft',
  'approved',
  'scheduled',
  'published',
  'failed',
  'rejected',
]);
export type PostStatus = z.infer<typeof postStatusSchema>;

/** `api`: published by the worker. `manual`: a person posts it and marks it as posted. */
export const publishModeSchema = z.enum(['api', 'manual']);
export type PublishMode = z.infer<typeof publishModeSchema>;

export const approvalDecisionSchema = z.enum(['approved', 'rejected']);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/** A post as the HTTP API lists it. */
export const postSummarySchema = z.object({
  id: z.string().uuid(),
  brandId: z.string().uuid(),
  topicId: z.string().uuid().nullable(),
  platform: platformSchema,
  format: postFormatSchema,
  status: postStatusSchema,
  publishMode: publishModeSchema,
  scheduledAt: z.string().datetime({ offset: true }).nullable(),
  publishedAt: z.string().datetime({ offset: true }).nullable(),
  createdAt: z.string().datetime({ offset: true }),
});
export type PostSummary = z.infer<typeof postSummarySchema>;

export const postListResponseSchema = z.object({ posts: z.array(postSummarySchema) });
export type PostListResponse = z.infer<typeof postListResponseSchema>;
