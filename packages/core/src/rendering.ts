import { z } from 'zod';

/**
 * Rendering a post version (issue #9): its media slots resolved (a library photo, a generated
 * picture or clip saved to the library, or nothing), then images, carousel slides or a short
 * video drawn from the brand's template on the server. Versions are immutable, so what a render
 * produced is stored next to the version, as a render set: its status, the files and the checks
 * the renderer raised. Plain data, no I/O.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });

/**
 * - `queued`: waiting for the worker (a new version, or a person asked to render again).
 * - `rendering`: the worker is resolving the media slots, waiting for a video job, or drawing.
 * - `done`: the files are stored; a set with error checks is still done, and shows them.
 * - `failed`: nothing usable was produced (no template, the renderer threw, superseded…);
 *   `reason` says why.
 */
export const renderStatusSchema = z.enum(['queued', 'rendering', 'done', 'failed']);
export type RenderStatus = z.infer<typeof renderStatusSchema>;

/**
 * The checks a render raises, next to the version's drafting checks:
 * - from the renderer's report (`reportChecks` in packages/render): `text_overflow`,
 *   `missing_image` (errors), `low_contrast`, `image_upscaled`, `missing_glyph`,
 *   `font_fallback` (warnings), and `over_duration` for a video past the template's maximum;
 * - from resolving the slots: `media_unresolved` (a slot got no picture: no library match, the
 *   generation step is `none` or not configured, or the item cannot be used any more),
 *   `generation_refused` (the provider's content policy, the budget, or the people rule
 *   refused it) and `generation_failed` (any other provider error);
 * - `voice_skipped`: a video went out with captions only (no voice step, no voice id, or the
 *   voice call was refused or failed).
 */
export const renderCheckCodeSchema = z.enum([
  'text_overflow',
  'missing_image',
  'low_contrast',
  'image_upscaled',
  'missing_glyph',
  'font_fallback',
  'over_duration',
  'media_unresolved',
  'generation_refused',
  'generation_failed',
  'voice_skipped',
]);
export type RenderCheckCode = z.infer<typeof renderCheckCodeSchema>;

export const renderCheckSchema = z.object({
  code: renderCheckCodeSchema,
  /** `error`: must be fixed before posting. `warning`: a person decides. */
  severity: z.enum(['error', 'warning']),
  where: z.string(),
  message: z.string(),
});
export type RenderCheck = z.infer<typeof renderCheckSchema>;

/**
 * How one media-plan slot was filled for this render.
 * - `library`: the item the version points to.
 * - `generated`: made for this render and saved to the library as `ai_generated`.
 * - `pending`: a video job is running.
 * - `unresolved`: no picture; a check says why. The render shows the gap, never a silent blank.
 * - `none`: a text-only slot.
 */
export const renderSlotSchema = z.object({
  slot: z.string(),
  slotIndex: z.number().int().nonnegative(),
  status: z.enum(['library', 'generated', 'pending', 'unresolved', 'none']),
  kind: z.enum(['image', 'video']).nullable(),
  mediaId: uuid.nullable(),
  /** The item's source: `ai_generated` items draw the AI badge. */
  aiGenerated: z.boolean(),
  /** `provider/model` for a generated item. */
  model: z.string().nullable().default(null),
  reason: z.string().nullable().default(null),
});
export type RenderSlot = z.infer<typeof renderSlotSchema>;

/** One stored output file: a PNG (image, carousel slide) or an MP4. */
export const renderFileSchema = z.object({
  id: uuid,
  renderSetId: uuid,
  postVersionId: uuid,
  kind: z.enum(['image', 'video']),
  /** 0 for a single image or a video; the slide's position (from 0) in a carousel. */
  index: z.number().int().nonnegative(),
  mime: z.enum(['image/png', 'video/mp4']),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  durationSeconds: z.number().nonnegative().nullable(),
  sizeBytes: z.number().int().positive(),
  createdAt: timestamp,
});
export type RenderFile = z.infer<typeof renderFileSchema>;

export const renderSetSchema = z.object({
  id: uuid,
  postId: uuid,
  postVersionId: uuid,
  /** `version`: a new version was written. `retry`: a person asked to render again. */
  trigger: z.enum(['version', 'retry']),
  status: renderStatusSchema,
  reason: z.string().nullable(),
  /** Who asked for a `retry`; null for a render of a new version. */
  requestedBy: z.string().nullable(),
  slots: z.array(renderSlotSchema),
  checks: z.array(renderCheckSchema),
  /** The AI badge is drawn on the output (a slot is generated or AI-made). */
  aiBadge: z.boolean(),
  /** Whether a voice track was generated (videos only). */
  voice: z.boolean(),
  files: z.array(renderFileSchema),
  queuedAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});
export type RenderSet = z.infer<typeof renderSetSchema>;

/** `GET /posts/:id/renders`: every render set of the post, newest first. */
export const postRendersResponseSchema = z.object({
  renders: z.array(renderSetSchema),
  /** What rendering cost per version (generated media and voice), from the cost log, USD. */
  costByVersion: z.record(z.string(), z.number().nonnegative()),
});
export type PostRendersResponse = z.infer<typeof postRendersResponseSchema>;

export const renderRequestBodySchema = z
  .object({ requestedBy: z.string().trim().min(1).max(200) })
  .strict();
export type RenderRequestBody = z.input<typeof renderRequestBodySchema>;

/** `POST /posts/:id/render`: the queued set (or the one already queued or rendering). */
export const renderResponseSchema = z.object({ render: renderSetSchema });
export type RenderResponse = z.infer<typeof renderResponseSchema>;

/**
 * One line of a version's combined checks: its drafting checks (stored with the version) and
 * the checks of its current render, each saying where it came from.
 */
export const combinedCheckSchema = z.object({
  source: z.enum(['draft', 'render']),
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  where: z.string(),
  message: z.string(),
  match: z.string().optional(),
  mediaId: uuid.optional(),
});
export type CombinedCheck = z.infer<typeof combinedCheckSchema>;
