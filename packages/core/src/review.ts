import { z } from 'zod';
import type { DraftCheck } from './drafting.js';
import type { PostContent } from './records.js';
import type { RenderCheck, RenderSet } from './rendering.js';

/**
 * The review of one post version (issue #10): every check that stands against it, in one list,
 * which of them block approval, and its quality score. Plain data and pure functions: the
 * server builds the review when it reads a post, and the approval gate (store/posts.ts) and the
 * database trigger of migration 0007 apply the same blocking rules.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });

export const checkSeveritySchema = z.enum(['error', 'warning', 'info']);
export type CheckSeverity = z.infer<typeof checkSeveritySchema>;

// --- Quality checks (deterministic, stored with the version) -----------------------

/**
 * The deterministic quality checks run when a version is written, next to the drafting checks.
 * None of them blocks approval: they guide a person and feed the quality score.
 * - `hook`: the first line, cover slide or first beat, scored with the hookscore rules
 *   (skills/_lib/hookscore.py); `score` is its 0-100 score.
 * - `one_idea`: more than one call to action, or many figures: a post carries one idea.
 * - `caption_length`: the first line against the platform's visible window, or empty text.
 * - `slop`: a stock word, phrase or structure from skills/_lib/slop.json.
 * - `readability`: long sentences, with thresholds per language (es, en; others generic).
 * - `hashtag_hygiene`: repeated hashtags, a hashtag in the first line, a hashtag naming a
 *   brand's never-mention name.
 * - `cta`: the topic's audience asks for a call to action (`cta: true` in audiences.yaml) and
 *   the post has none.
 * - `link_policy`: a link where the platform does not make links clickable.
 */
export const qualityCheckCodeSchema = z.enum([
  'hook',
  'one_idea',
  'caption_length',
  'slop',
  'readability',
  'hashtag_hygiene',
  'cta',
  'link_policy',
]);
export type QualityCheckCode = z.infer<typeof qualityCheckCodeSchema>;

export const qualityCheckSchema = z.object({
  code: qualityCheckCodeSchema,
  severity: checkSeveritySchema,
  where: z.string(),
  message: z.string(),
  match: z.string().optional(),
  /** `hook`: the hook's score, 0 to 100. */
  score: z.number().min(0).max(100).optional(),
});
export type QualityCheck = z.infer<typeof qualityCheckSchema>;

// --- Acknowledgements and the model's review -----------------------------------------

/**
 * A person said "I checked this figure" (or quote) for one check of one version. It unblocks
 * that check on that version only: a new version has new checks and needs its own.
 */
export const checkAcknowledgementSchema = z.object({
  id: uuid,
  postVersionId: uuid,
  /** The check's id in the version's review: `draft:<index>`. */
  checkId: z.string(),
  code: z.string(),
  match: z.string().nullable(),
  acknowledgedBy: z.string(),
  acknowledgedAt: timestamp,
});
export type CheckAcknowledgement = z.infer<typeof checkAcknowledgementSchema>;

export const rubricScoreSchema = z.object({
  score: z.number().int().min(1).max(5),
  reason: z.string(),
});
export type RubricScore = z.infer<typeof rubricScoreSchema>;

/**
 * The optional model-based review of a version, through the `check` step. Never blocking.
 * - `done`: scored; `skipped`: the step is not configured; `refused`: the budget refused the
 *   call; `failed`: the call or its output failed.
 */
export const modelReviewSchema = z.object({
  postVersionId: uuid,
  status: z.enum(['done', 'skipped', 'refused', 'failed']),
  model: z.string().nullable(),
  scores: z
    .object({ hook: rubricScoreSchema, clarity: rubricScoreSchema, voice: rubricScoreSchema })
    .nullable(),
  reason: z.string().nullable(),
  /** The check model is from the drafter's own provider. */
  sameProvider: z.boolean().default(false),
  createdAt: timestamp,
});
export type ModelReview = z.infer<typeof modelReviewSchema>;

// --- The combined review ----------------------------------------------------------------

/**
 * - `draft`: the drafting checks stored with the version (limits, rules, facts);
 * - `quality`: the quality checks stored with the version;
 * - `render`: the version's current render, or why it has none;
 * - `media`: a library item in the version that cannot be used now (consent, deleted);
 * - `model`: the model's rubric, or why there is none.
 */
export const checkSourceSchema = z.enum(['draft', 'quality', 'render', 'media', 'model']);
export type CheckSource = z.infer<typeof checkSourceSchema>;

export const versionCheckSchema = z.object({
  /** Stable within a version: `draft:3`, `quality:0`, `render:1`, `render:status`… */
  id: z.string(),
  source: checkSourceSchema,
  code: z.string(),
  severity: checkSeveritySchema,
  /** Which part of the post: `text`, `slide 3 headline`, `media`… */
  location: z.string(),
  message: z.string(),
  match: z.string().optional(),
  mediaId: uuid.optional(),
  /** Approval is refused while this check stands. */
  blocking: z.boolean(),
  /** A person can unblock it by saying they checked it (figures and quotes). */
  acknowledgeable: z.boolean(),
  acknowledgement: z.object({ by: z.string(), at: timestamp }).nullable(),
  /** `hook`: its 0-100 score. */
  score: z.number().optional(),
});
export type VersionCheck = z.infer<typeof versionCheckSchema>;

export const versionReviewSchema = z.object({
  /** Blocking first, then errors, warnings and notes. */
  checks: z.array(versionCheckSchema),
  /** The ids of the checks that block approval now. */
  blocking: z.array(z.string()),
  /** 0 to 100, from the deterministic checks (see `qualityScore`). */
  qualityScore: z.number().int().min(0).max(100),
  modelReview: modelReviewSchema.nullable(),
});
export type VersionReview = z.infer<typeof versionReviewSchema>;

// --- Blocking rules -----------------------------------------------------------------------

/** Drafting checks a person can acknowledge, one by one, per version. */
export const ACKNOWLEDGEABLE_CODES: readonly string[] = ['check_figure', 'check_quote'];
/** Drafting checks that always block: the brand's rules, its disclosures, placeholders. */
export const BLOCKING_DRAFT_CODES: readonly string[] = [
  'brand_rule',
  'missing_disclosure',
  'placeholder',
];

/**
 * Whether a drafting check blocks approval. Hard platform and template limits, brand rules
 * (banned words and claims, never-mention names, off-limits topics, forbidden contact data),
 * missing disclosures and placeholders always do; figures and quotes not traced to a signal do
 * until a person acknowledges them. The same rule is in migration 0007's trigger.
 */
export function draftCheckBlocking(check: Pick<DraftCheck, 'code' | 'hardLimit'>) {
  if (check.hardLimit || BLOCKING_DRAFT_CODES.includes(check.code)) return 'always' as const;
  if (ACKNOWLEDGEABLE_CODES.includes(check.code)) return 'unless_acknowledged' as const;
  return 'never' as const;
}

/** Every render error blocks (text cut, picture missing, generation failed…). */
export const renderCheckBlocking = (check: Pick<RenderCheck, 'severity'>) =>
  check.severity === 'error';

/**
 * The one-line verdict on a version, over every check of its review (drafting, quality, render,
 * media and the model's): how many block approval and how many a person should look at. "No
 * problems" only when nothing anywhere is left; notes (info) do not count.
 */
export function reviewSummary(checks: readonly Pick<VersionCheck, 'blocking' | 'severity'>[]): {
  blocking: number;
  warnings: number;
  text: string;
} {
  const blocking = checks.filter((c) => c.blocking).length;
  const warnings = checks.filter((c) => !c.blocking && c.severity !== 'info').length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const toCheck = warnings > 0 ? plural(warnings, 'warning to check', 'warnings to check') : null;
  const text =
    blocking > 0
      ? `${plural(blocking, 'must-fix problem', 'must-fix problems')}${toCheck ? `, ${toCheck}` : ''}.`
      : toCheck
        ? `No must-fix problems; ${toCheck}.`
        : 'No problems found by the checks.';
  return { blocking, warnings, text };
}

// --- Quality score ------------------------------------------------------------------------

/**
 * The quality score of a version, 0 to 100, computed only from its deterministic checks
 * (drafting, quality, render and media; never the model's rubric):
 *
 *   score = 100 − Σ over check codes of min(40, Σ penalties of that code's checks)
 *
 * where a check's penalty is 20 for an error and 6 for a warning, 0 for a note (info) and 0 for
 * an acknowledged figure or quote; a `hook` check's penalty is (100 − hook score) / 5, rounded
 * (0 to 20) whatever its severity; a `library_suggestion` (a real photo is available) costs 0.
 * The cap per code keeps one repeated problem (ten stock words) from hiding every other one.
 * The result is rounded and kept between 0 and 100.
 */
export const QUALITY_PENALTY = { error: 20, warning: 6, info: 0 } as const;
export const QUALITY_CAP_PER_CODE = 40;

export function checkPenalty(
  check: Pick<VersionCheck, 'code' | 'severity' | 'acknowledgement' | 'score'>,
): number {
  if (check.acknowledgement) return 0;
  if (check.code === 'library_suggestion') return 0;
  if (check.code === 'hook' && typeof check.score === 'number') {
    return Math.round((100 - check.score) / 5);
  }
  return QUALITY_PENALTY[check.severity];
}

export function qualityScore(
  checks: readonly Pick<
    VersionCheck,
    'source' | 'code' | 'severity' | 'acknowledgement' | 'score'
  >[],
): number {
  const byCode = new Map<string, number>();
  for (const check of checks) {
    if (check.source === 'model') continue;
    const key = `${check.source}:${check.code}`;
    byCode.set(key, (byCode.get(key) ?? 0) + checkPenalty(check));
  }
  let penalty = 0;
  for (const value of byCode.values()) penalty += Math.min(QUALITY_CAP_PER_CODE, value);
  return Math.max(0, Math.min(100, Math.round(100 - penalty)));
}

// --- Building the review ------------------------------------------------------------------

export interface ReviewInput {
  version: {
    id: string;
    content: PostContent;
    checks: readonly DraftCheck[];
    quality: readonly QualityCheck[];
  };
  /** The post's render sets for this version, newest first. */
  renders: readonly RenderSet[];
  acknowledgements: readonly CheckAcknowledgement[];
  /** Library items in this version that cannot be used now. */
  unusableMedia: readonly { slot: string; mediaId: string; reason: string }[];
  modelReview: ModelReview | null;
}

const SEVERITY_ORDER: Record<CheckSeverity, number> = { error: 0, warning: 1, info: 2 };

export function buildReview(input: ReviewInput): VersionReview {
  const { version } = input;
  const ackOf = (id: string) => input.acknowledgements.find((a) => a.checkId === id) ?? null;
  const checks: VersionCheck[] = [];

  version.checks.forEach((c, i) => {
    const id = `draft:${i}`;
    const rule = draftCheckBlocking(c);
    const ack = rule === 'unless_acknowledged' ? ackOf(id) : null;
    checks.push({
      id,
      source: 'draft',
      code: c.code,
      severity: c.severity,
      location: c.where,
      message: c.message,
      ...(c.match !== undefined ? { match: c.match } : {}),
      ...(c.mediaId !== undefined ? { mediaId: c.mediaId } : {}),
      blocking: rule === 'always' || (rule === 'unless_acknowledged' && !ack),
      acknowledgeable: rule === 'unless_acknowledged',
      acknowledgement: ack ? { by: ack.acknowledgedBy, at: ack.acknowledgedAt } : null,
    });
  });

  version.quality.forEach((c, i) => {
    checks.push({
      id: `quality:${i}`,
      source: 'quality',
      code: c.code,
      severity: c.severity,
      location: c.where,
      message: c.message,
      ...(c.match !== undefined ? { match: c.match } : {}),
      ...(c.score !== undefined ? { score: c.score } : {}),
      blocking: false,
      acknowledgeable: false,
      acknowledgement: null,
    });
  });

  if (version.content.mediaPlan?.templateId) {
    const done = input.renders.find((s) => s.status === 'done');
    const latest = input.renders[0];
    if (!done) {
      const pending = latest && (latest.status === 'queued' || latest.status === 'rendering');
      checks.push({
        id: 'render:status',
        source: 'render',
        code: pending ? 'render_pending' : 'render_failed',
        severity: 'error',
        location: 'media',
        message: pending
          ? 'the render is not finished: approve the post once you have seen it'
          : `no finished render${latest?.reason ? `: ${latest.reason}` : ''}`,
        blocking: true,
        acknowledgeable: false,
        acknowledgement: null,
      });
    } else {
      done.checks.forEach((c, i) => {
        checks.push({
          id: `render:${i}`,
          source: 'render',
          code: c.code,
          severity: c.severity,
          location: c.where,
          message: c.message,
          blocking: renderCheckBlocking(c),
          acknowledgeable: false,
          acknowledgement: null,
        });
      });
    }
  }

  input.unusableMedia.forEach((m, i) => {
    checks.push({
      id: `media:${i}`,
      source: 'media',
      code: 'media_unusable',
      severity: 'error',
      location: `${m.slot} media`,
      message: m.reason,
      mediaId: m.mediaId,
      blocking: true,
      acknowledgeable: false,
      acknowledgement: null,
    });
  });

  const review = input.modelReview;
  if (!review) {
    checks.push(modelNote('model:pending', 'model_review', 'not reviewed by the check model yet'));
  } else if (review.status !== 'done' || !review.scores) {
    const what =
      review.status === 'skipped'
        ? 'the check step is not configured'
        : review.status === 'refused'
          ? 'the budget refused the check'
          : 'the check failed';
    checks.push(
      modelNote(
        'model:status',
        'model_review',
        `no model review: ${what}${review.reason ? ` (${review.reason})` : ''}`,
      ),
    );
  } else {
    const labels = { hook: 'Hook', clarity: 'Clarity', voice: 'Brand voice fit' } as const;
    for (const key of ['hook', 'clarity', 'voice'] as const) {
      const s = review.scores[key];
      checks.push({
        ...modelNote(`model:${key}`, `model_${key}`, `${labels[key]} ${s.score}/5: ${s.reason}`),
        score: s.score,
      });
    }
    if (review.sameProvider) {
      checks.push(
        modelNote(
          'model:provider',
          'model_same_provider',
          'the check model is from the drafter’s provider: configure another one for an independent read',
        ),
      );
    }
  }

  checks.sort((a, b) =>
    a.blocking === b.blocking
      ? SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
      : a.blocking
        ? -1
        : 1,
  );
  return {
    checks,
    blocking: checks.filter((c) => c.blocking).map((c) => c.id),
    qualityScore: qualityScore(checks),
    modelReview: review,
  };
}

function modelNote(id: string, code: string, message: string): VersionCheck {
  return {
    id,
    source: 'model',
    code,
    severity: 'info',
    location: 'post',
    message,
    blocking: false,
    acknowledgeable: false,
    acknowledgement: null,
  };
}
