import { describe, expect, it } from 'vitest';
import type { DraftCheck } from '../drafting.js';
import type { RenderSet } from '../rendering.js';
import type { PostContent } from '../records.js';
import type { QualityCheck, ReviewInput } from '../review.js';
import {
  buildReview,
  checkPenalty,
  draftCheckBlocking,
  qualityScore,
  reviewSummary,
} from '../review.js';

const VERSION = '00000000-0000-4000-8000-0000000000a1';
const POST = '00000000-0000-4000-8000-0000000000b1';
const content = (templateId: string | null = null): PostContent => ({
  text: 'Wrap the pipes by the outside walls first.',
  media: [],
  hashtags: [],
  ...(templateId ? { mediaPlan: { templateId, slots: [] } } : {}),
});
const check = (
  code: DraftCheck['code'],
  severity: DraftCheck['severity'] = 'error',
  extra: Partial<DraftCheck> = {},
): DraftCheck => ({
  code,
  severity,
  where: 'text',
  message: code,
  hardLimit: false,
  ...extra,
});
const renderSet = (status: RenderSet['status'], checks: RenderSet['checks'] = []): RenderSet => ({
  id: '00000000-0000-4000-8000-0000000000c1',
  postId: POST,
  postVersionId: VERSION,
  trigger: 'version',
  status,
  reason: status === 'failed' ? 'the image model failed' : null,
  requestedBy: null,
  slots: [],
  checks,
  aiBadge: false,
  voice: false,
  files: [],
  queuedAt: '2026-01-08T09:00:00.000Z',
  startedAt: null,
  finishedAt: null,
});
const input = (
  over: Partial<ReviewInput> & {
    checks?: DraftCheck[];
    quality?: QualityCheck[];
    templateId?: string | null;
  } = {},
): ReviewInput => ({
  version: {
    id: VERSION,
    content: content(over.templateId ?? null),
    checks: over.checks ?? [],
    quality: over.quality ?? [],
  },
  renders: over.renders ?? [],
  acknowledgements: over.acknowledgements ?? [],
  unusableMedia: over.unusableMedia ?? [],
  modelReview: over.modelReview ?? null,
});
const blockingCodes = (i: ReviewInput) =>
  buildReview(i)
    .checks.filter((c) => c.blocking)
    .map((c) => c.code);

describe('the approval gate rules', () => {
  it('blocks on hard limits, brand rules, disclosures and placeholders', () => {
    expect(draftCheckBlocking(check('length', 'error', { hardLimit: true }))).toBe('always');
    for (const code of ['brand_rule', 'missing_disclosure', 'placeholder'] as const) {
      expect(draftCheckBlocking(check(code))).toBe('always');
    }
    expect(draftCheckBlocking(check('check_figure', 'warning'))).toBe('unless_acknowledged');
    expect(draftCheckBlocking(check('check_quote', 'warning'))).toBe('unless_acknowledged');
    expect(draftCheckBlocking(check('hashtags', 'warning'))).toBe('never');
  });

  it('blocks a template version until it has a finished render without errors', () => {
    expect(blockingCodes(input({ templateId: 'single-headline' }))).toEqual(['render_failed']);
    expect(
      blockingCodes(input({ templateId: 'single-headline', renders: [renderSet('queued')] })),
    ).toEqual(['render_pending']);
    expect(
      blockingCodes(input({ templateId: 'single-headline', renders: [renderSet('failed')] })),
    ).toEqual(['render_failed']);
    const overflow = renderSet('done', [
      { code: 'text_overflow', severity: 'error', where: 'slide 1', message: 'does not fit' },
      { code: 'low_contrast', severity: 'warning', where: 'slide 1', message: 'hard to read' },
    ]);
    expect(blockingCodes(input({ templateId: 'single-headline', renders: [overflow] }))).toEqual([
      'text_overflow',
    ]);
    expect(
      blockingCodes(input({ templateId: 'single-headline', renders: [renderSet('done')] })),
    ).toEqual([]);
    // A text-only post needs no render.
    expect(blockingCodes(input())).toEqual([]);
  });

  it('blocks library media that cannot be used', () => {
    const review = buildReview(
      input({
        unusableMedia: [
          { slot: 'image', mediaId: VERSION, reason: 'shows people and no consent is recorded' },
        ],
      }),
    );
    expect(review.blocking).toEqual(['media:0']);
  });

  it('unblocks a figure only with an acknowledgement of that check', () => {
    const checks = [
      check('check_figure', 'warning', { match: '40%' }),
      check('check_quote', 'warning'),
    ];
    expect(buildReview(input({ checks })).blocking).toEqual(['draft:0', 'draft:1']);
    const acked = buildReview(
      input({
        checks,
        acknowledgements: [
          {
            id: '00000000-0000-4000-8000-0000000000d1',
            postVersionId: VERSION,
            checkId: 'draft:0',
            code: 'check_figure',
            match: '40%',
            acknowledgedBy: 'ana@example.com',
            acknowledgedAt: '2026-01-08T10:00:00.000Z',
          },
        ],
      }),
    );
    expect(acked.blocking).toEqual(['draft:1']);
    expect(acked.checks.find((c) => c.id === 'draft:0')).toMatchObject({
      blocking: false,
      acknowledgeable: true,
      acknowledgement: { by: 'ana@example.com', at: '2026-01-08T10:00:00.000Z' },
    });
  });

  it('never blocks on quality checks or the model review, and lists blocking checks first', () => {
    const review = buildReview(
      input({
        checks: [check('hashtags', 'warning'), check('brand_rule')],
        quality: [{ code: 'slop', severity: 'warning', where: 'text', message: 'stock phrasing' }],
      }),
    );
    expect(review.checks[0]).toMatchObject({ code: 'brand_rule', blocking: true });
    expect(review.checks.filter((c) => c.source !== 'draft').every((c) => !c.blocking)).toBe(true);
    expect(review.checks.some((c) => c.source === 'model')).toBe(true);
  });
});

describe('the quality score', () => {
  const vc = (code: string, severity: 'error' | 'warning' | 'info', extra = {}) => ({
    source: 'quality' as const,
    code,
    severity,
    acknowledgement: null,
    ...extra,
  });

  it('is 100 minus 20 per error and 6 per warning, capped at 40 per code', () => {
    expect(qualityScore([])).toBe(100);
    expect(qualityScore([vc('slop', 'warning')])).toBe(94);
    expect(qualityScore([vc('slop', 'warning'), vc('readability', 'info')])).toBe(94);
    expect(qualityScore([{ ...vc('brand_rule', 'error'), source: 'draft' as const }])).toBe(80);
    // Ten stock phrases cost 40, not 60.
    expect(qualityScore(Array.from({ length: 10 }, () => vc('slop', 'warning')))).toBe(60);
    // Three codes at their cap, then a fourth: never below 0.
    const many = ['a', 'b', 'c'].flatMap((code) =>
      Array.from({ length: 3 }, () => vc(code, 'error')),
    );
    expect(qualityScore(many)).toBe(0);
  });

  it('charges the hook by its score, nothing for an acknowledged figure, and ignores the model', () => {
    expect(checkPenalty(vc('hook', 'info', { score: 80 }))).toBe(4);
    expect(checkPenalty(vc('hook', 'warning', { score: 0 }))).toBe(20);
    const acked = {
      ...vc('check_figure', 'warning'),
      source: 'draft' as const,
      acknowledgement: { by: 'ana', at: '2026-01-08T10:00:00.000Z' },
    };
    expect(qualityScore([acked])).toBe(100);
    expect(qualityScore([{ ...vc('model_hook', 'info'), source: 'model' as const }])).toBe(100);
    expect(
      qualityScore([
        vc('hook', 'info', { score: 72 }),
        vc('slop', 'warning'),
        { ...vc('check_figure', 'warning'), source: 'draft' as const },
      ]),
    ).toBe(100 - 6 - 6 - 6);
  });

  it('is the score buildReview reports', () => {
    const review = buildReview(
      input({
        checks: [check('brand_rule')],
        quality: [
          {
            code: 'hook',
            severity: 'info',
            where: 'first line',
            message: 'hook 90/100',
            score: 90,
          },
        ],
      }),
    );
    expect(review.qualityScore).toBe(100 - 20 - 2);
  });
});

describe('the verdict line of a version', () => {
  const c = (blocking: boolean, severity: 'error' | 'warning' | 'info') => ({ blocking, severity });

  it('counts every source: a clean draft with a render error is not "no problems"', () => {
    // A render error (blocking) and a render warning; the drafting checks are empty.
    expect(reviewSummary([c(true, 'error'), c(true, 'error'), c(false, 'warning')])).toEqual({
      blocking: 2,
      warnings: 1,
      text: '2 must-fix problems, 1 warning to check.',
    });
    expect(reviewSummary([c(true, 'error')]).text).toBe('1 must-fix problem.');
    expect(reviewSummary([c(false, 'warning'), c(false, 'warning')]).text).toBe(
      'No must-fix problems; 2 warnings to check.',
    );
  });

  it('says "no problems" only when nothing but notes is left', () => {
    expect(reviewSummary([]).text).toBe('No problems found by the checks.');
    expect(reviewSummary([c(false, 'info')])).toMatchObject({ blocking: 0, warnings: 0 });
  });

  it('an AI label without AI media is a warning that does not block', () => {
    expect(draftCheckBlocking({ code: 'unneeded_disclosure', hardLimit: false })).toBe('never');
  });
});
