import { z } from 'zod';
import { platformSchema } from './domain.js';

/**
 * What the drafter writes and stores (docs/design.md §1 step 4, issue #8): the parts of a
 * post's content beyond its text, the deterministic checks run on every version, how a version
 * was generated, and the draft runs. Plain data, no I/O; records.ts builds on it.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });

// --- Content ---------------------------------------------------------------------

/** One carousel slide: a short headline and the line or two under it. */
export const slideSchema = z.object({
  headline: z.string(),
  body: z.string().default(''),
});
export type Slide = z.infer<typeof slideSchema>;

/**
 * Where a media slot's picture or clip will come from. Nothing is rendered or generated while
 * drafting (issues #9 and #34): only the plan is stored.
 * - `library`: a photo or clip from the brand's own uploads, found by `query`.
 * - `generate`: an AI image or clip from `prompt`; the post then needs the AI disclosure.
 * - `none`: the slot is text only (the template's colours and type).
 */
export const mediaSourceSchema = z.enum(['library', 'generate', 'none']);
export type MediaSource = z.infer<typeof mediaSourceSchema>;

/**
 * The library item chosen for a slot (issue #27). Written with the version, never changed:
 * swapping it makes a new version. `source` is the item's own source at the time, so a post
 * using an `ai_generated` item gets the AI disclosure check.
 */
export const resolvedMediaSchema = z.object({
  mediaId: uuid,
  kind: z.enum(['image', 'video']),
  source: z.enum(['own', 'stock_licensed', 'ai_generated']),
  /** The library search score (0 to 1); null when a person picked the item. */
  score: z.number().min(0).max(1).nullable(),
  /** `drafter`, or the person who picked it. */
  chosenBy: z.string(),
});
export type ResolvedMedia = z.infer<typeof resolvedMediaSchema>;

export const mediaSlotPlanSchema = z.object({
  /** Which slot of the template: `image`, `slide-1`, `cover`… */
  slot: z.string().min(1),
  source: mediaSourceSchema,
  query: z.string().nullable().default(null),
  prompt: z.string().nullable().default(null),
  /** Alt text for the finished picture; null only for a text-only slot. */
  alt: z.string().nullable().default(null),
  /** The library item in this slot; absent while unresolved (and for generate/none slots). */
  resolved: resolvedMediaSchema.optional(),
});
export type MediaSlotPlan = z.infer<typeof mediaSlotPlanSchema>;

export const mediaPlanSchema = z.object({
  /** A layout from the brand kit's `templates/`, by id; null for a text-only post. */
  templateId: z.string().nullable(),
  slots: z.array(mediaSlotPlanSchema).default([]),
});
export type MediaPlan = z.infer<typeof mediaPlanSchema>;

/**
 * Music for a Reel or short video (issue #45): what to look for in the platform's own sound
 * picker. Only a suggestion: the app never adds or licenses audio, and a business account may
 * see a commercial-only library, so a person picks the track when posting.
 */
export const musicSuggestionSchema = z.object({
  /** How it should feel: "warm, reassuring". */
  mood: z.string().trim().min(1).max(80),
  /** "slow, about 80 BPM", "upbeat". */
  tempo: z.string().trim().min(1).max(60),
  genre: z.string().trim().min(1).max(80),
  /** Two or three songs or sound styles to search for in the platform's picker. */
  searchTerms: z.array(z.string().trim().min(1).max(100)).min(2).max(3),
  /** Anything else the person should know (keep the voice-over audible, no lyrics…). */
  note: z.string().trim().min(1).max(300).optional(),
});
export type MusicSuggestion = z.infer<typeof musicSuggestionSchema>;

/** Shown wherever a music suggestion is: business accounts often get a smaller library. */
export const MUSIC_LIBRARY_NOTE =
  'Business and creator accounts may only see a commercial-use library: if a song is not there, pick a sound in the same mood and tempo.';

// --- Checks ----------------------------------------------------------------------

/**
 * The deterministic checks run right after drafting (the cheap part of issue #10):
 * - `length`, `hashtags`, `mentions`, `slides`: platform limits from skills/_lib/platforms.json
 *   and the template's slide range;
 * - `template`: the template does not exist, has another format or no size for the platform;
 * - `slide_text`: a slide headline or body longer than the carousel guidance;
 * - `brand_rule`, `missing_disclosure`: the brand's rules.yaml (core `checkRules`);
 * - `unneeded_disclosure`: the text says a picture was made with AI while none is (a warning);
 * - `placeholder`: a `{{...}}` left unresolved;
 * - `check_figure`: a number, price, percentage or date not found in the cited signals;
 * - `check_quote`: a quotation not found in the cited signals;
 * - `no_library_match`: a `library` slot found no usable item in the brand's library;
 * - `library_suggestion`: a `generate` slot has a strong match in the library (a real photo
 *   is preferred; the item is suggested, never swapped in silently).
 */
export const draftCheckCodeSchema = z.enum([
  'length',
  'hashtags',
  'mentions',
  'slides',
  'template',
  'slide_text',
  'brand_rule',
  'missing_disclosure',
  'unneeded_disclosure',
  'placeholder',
  'check_figure',
  'check_quote',
  'no_library_match',
  'library_suggestion',
]);
export type DraftCheckCode = z.infer<typeof draftCheckCodeSchema>;

export const draftCheckSchema = z.object({
  code: draftCheckCodeSchema,
  /** `error`: must be fixed before posting. `warning`: a person decides. */
  severity: z.enum(['error', 'warning']),
  /** Which part of the post: `text`, `title`, `post 2`, `slide 3 headline`, `media`… */
  where: z.string(),
  message: z.string(),
  match: z.string().optional(),
  /** The library item a `library_suggestion` points to. */
  mediaId: uuid.optional(),
  /**
   * A verified platform limit or the template's limit is broken. It blocks approval; the drafter
   * asks the model once more with the problems, and a second miss is kept and flagged, never
   * trimmed.
   */
  hardLimit: z.boolean().default(false),
});
export type DraftCheck = z.infer<typeof draftCheckSchema>;

// --- Generation ------------------------------------------------------------------

export const draftAttemptSchema = z.object({
  at: timestamp,
  /** Null when the attempt produced a usable draft. */
  error: z.string().nullable(),
  /** Hard-limit problems found in this attempt's draft. */
  hardLimitViolations: z.number().int().nonnegative().default(0),
});
export type DraftAttempt = z.infer<typeof draftAttemptSchema>;

/** How a version was produced by the drafter (absent for a version written by a person). */
export const draftGenerationSchema = z.object({
  promptVersion: z.string(),
  /** `provider/model`. */
  model: z.string().nullable(),
  draftRunId: uuid.nullable(),
  attempts: z.array(draftAttemptSchema),
  /** The first draft broke a hard limit and the model was asked once more. */
  retried: z.boolean(),
  /** Who asked for a redraft, when this version is one. */
  requestedBy: z.string().nullable().default(null),
  /**
   * The check codes that sent the first draft back for its one automatic redraft (hard limits,
   * brand rules, a missing disclosure, a placeholder); empty when there was none.
   */
  redraftedFor: z.array(z.string()).default([]),
});
export type DraftGeneration = z.infer<typeof draftGenerationSchema>;

// --- Draft runs ------------------------------------------------------------------

/**
 * - `running`: the drafter is working on it.
 * - `succeeded`: every platform asked for got its draft.
 * - `partial`: some platforms got a draft, others failed or were refused.
 * - `refused`: the budget refused the call (AI off, step off, over the cap); nothing stored.
 * - `failed`: no draft could be stored.
 */
export const draftRunStatusSchema = z.enum([
  'running',
  'succeeded',
  'partial',
  'failed',
  'refused',
]);
export type DraftRunStatus = z.infer<typeof draftRunStatusSchema>;

export const draftRunPlatformSchema = z.object({
  platform: platformSchema,
  status: z.enum(['drafted', 'failed', 'refused', 'skipped']),
  postId: uuid.nullable(),
  reason: z.string().nullable(),
});
export type DraftRunPlatform = z.infer<typeof draftRunPlatformSchema>;

export const draftRunSchema = z.object({
  id: uuid,
  brandId: uuid,
  topicId: uuid,
  /** Set for a redraft: the post that got a new version. */
  postId: uuid.nullable(),
  kind: z.enum(['draft', 'redraft']),
  trigger: z.enum(['schedule', 'api']),
  status: draftRunStatusSchema,
  promptVersion: z.string(),
  model: z.string().nullable(),
  /** Why the run was refused or failed, or what went wrong on some platforms. */
  reason: z.string().nullable(),
  platforms: z.array(draftRunPlatformSchema),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
});
export type DraftRun = z.infer<typeof draftRunSchema>;
