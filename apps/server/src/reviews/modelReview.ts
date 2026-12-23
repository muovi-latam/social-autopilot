import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { BrandKit, PostContent } from '@social-autopilot/core';
import { postContentSchema, rubricScoreSchema } from '@social-autopilot/core';
import type { TextModel, ToolDefinition } from '@social-autopilot/llm';
import { BudgetRefusedError, DATA_BLOCK_RULES, dataBlock } from '@social-autopilot/llm';
import type { Database } from '../db/types.js';
import { withCostContext } from '../llm/budget.js';
import { listVersionsToReview, saveModelReview } from '../store/index.js';

/**
 * The optional model-based check (issue #10): the `check` step's model scores the latest
 * version of each draft post on hook, clarity and brand voice fit (1 to 5, a one-line reason
 * each). It runs in the worker's sweep, one call per version, under the `check` step's budget.
 * It never blocks approval and never changes a post: the scores are shown with the checks and
 * left out of the quality score. Without a `check` model, a budget refusal or a failure, the
 * version gets an info note saying why, once.
 */

export const CHECK_PROMPT_VERSION = 'check.v1';
export const SCORE_POST_TOOL = 'score_post';
const PROMPTS_DIR = resolve(import.meta.dirname, '..', '..', 'prompts');
const MAX_OUTPUT_TOKENS = 600;
const DEADLINE_MS = 60_000;

const scoresSchema = z.object({
  hook: rubricScoreSchema,
  clarity: rubricScoreSchema,
  voice: rubricScoreSchema,
});

const rubric = (what: string) => ({
  type: 'object',
  properties: {
    score: { type: 'integer', minimum: 1, maximum: 5 },
    reason: { type: 'string', description: `One short sentence: why this score for ${what}.` },
  },
  required: ['score', 'reason'],
});

export const scorePostTool: ToolDefinition = {
  name: SCORE_POST_TOOL,
  description: 'Score the post on hook, clarity and brand voice fit, 1 to 5, with a reason each.',
  inputSchema: {
    type: 'object',
    properties: {
      hook: rubric('the hook'),
      clarity: rubric('clarity'),
      voice: rubric('brand voice fit'),
    },
    required: ['hook', 'clarity', 'voice'],
  },
};

export async function loadCheckSystemPrompt(): Promise<string> {
  const text = await readFile(resolve(PROMPTS_DIR, `${CHECK_PROMPT_VERSION}.md`), 'utf8');
  if (!text.includes('{{DATA_BLOCK_RULES}}')) {
    throw new Error(`prompt ${CHECK_PROMPT_VERSION} has no {{DATA_BLOCK_RULES}} placeholder`);
  }
  return text.replace('{{DATA_BLOCK_RULES}}', DATA_BLOCK_RULES);
}

/** The post as the reviewer reads it. */
export function postForReview(platform: string, content: PostContent): string {
  const parts = [`platform: ${platform}`];
  if (content.title) parts.push(`title: ${content.title}`);
  parts.push(content.text);
  content.slides?.forEach((s, i) => parts.push(`slide ${i + 1}: ${s.headline} / ${s.body}`));
  content.script?.forEach((b, i) =>
    parts.push(`beat ${i + 1}: ${b.say}${b.onScreen ? ` [on screen: ${b.onScreen}]` : ''}`),
  );
  return parts.join('\n');
}

export interface ReviewDeps {
  db: Kysely<Database>;
  brand: { id: string; name: string };
  kit: BrandKit;
  /** The `check` step's model; throws a ModelConfigError when the step has none. */
  model: () => TextModel;
  /** The `draft` step's provider, to note a reviewer from the drafter's own provider. */
  drafterProvider: () => string | null;
  log?: (message: string) => void;
}

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Reviews one version and stores the outcome (done, skipped, refused or failed). */
export async function reviewVersion(
  deps: ReviewDeps,
  target: { postId: string; versionId: string },
): Promise<'done' | 'skipped' | 'refused' | 'failed'> {
  const save = async (
    status: 'done' | 'skipped' | 'refused' | 'failed',
    fields: {
      model?: string | null;
      scores?: z.infer<typeof scoresSchema> | null;
      reason: string | null;
      sameProvider?: boolean;
    },
  ) => {
    await saveModelReview(deps.db, {
      postVersionId: target.versionId,
      status,
      model: fields.model ?? null,
      scores: fields.scores ?? null,
      reason: fields.reason,
      sameProvider: fields.sameProvider ?? false,
    });
    return status;
  };

  let model: TextModel;
  try {
    model = deps.model();
  } catch (error) {
    return save('skipped', { reason: `the check step is not configured: ${describe(error)}` });
  }
  const row = await deps.db
    .selectFrom('post_versions as v')
    .innerJoin('posts as p', 'p.id', 'v.post_id')
    .select(['v.content', 'p.platform', 'p.brand_id'])
    .where('v.id', '=', target.versionId)
    .executeTakeFirst();
  if (!row || row.brand_id !== deps.brand.id) return 'skipped';
  const content = postContentSchema.parse(row.content);
  const name = `${model.provider}/${model.model}`;
  const sameProvider = deps.drafterProvider() === model.provider;
  try {
    const system = await loadCheckSystemPrompt();
    const user = [
      dataBlock('brand_name', deps.brand.name),
      dataBlock('brand_voice', deps.kit.voice),
      dataBlock('brand_rules', JSON.stringify(deps.kit.rules)),
      dataBlock('post', postForReview(row.platform, content)),
    ].join('\n\n');
    const result = await withCostContext(
      { postId: target.postId, postVersionId: target.versionId },
      () =>
        model.generate({
          system,
          messages: [{ role: 'user', content: user }],
          tools: [scorePostTool],
          toolChoice: { name: SCORE_POST_TOOL },
          maxTokens: MAX_OUTPUT_TOKENS,
          deadlineMs: DEADLINE_MS,
        }),
    );
    const call = result.toolCalls?.find((c) => c.name === SCORE_POST_TOOL);
    const parsed = scoresSchema.safeParse(call?.input);
    if (!parsed.success) {
      return save('failed', {
        model: name,
        reason: call
          ? 'the reviewer returned scores out of shape'
          : `the reviewer did not call ${SCORE_POST_TOOL}`,
        sameProvider,
      });
    }
    const oneLine = (s: { score: number; reason: string }) => ({
      score: s.score,
      reason: s.reason.split('\n')[0]?.trim().slice(0, 200) ?? '',
    });
    return save('done', {
      model: name,
      scores: {
        hook: oneLine(parsed.data.hook),
        clarity: oneLine(parsed.data.clarity),
        voice: oneLine(parsed.data.voice),
      },
      reason: null,
      sameProvider,
    });
  } catch (error) {
    if (error instanceof BudgetRefusedError) {
      return save('refused', {
        model: name,
        reason: `${error.reason}: ${error.message}`,
        sameProvider,
      });
    }
    return save('failed', { model: name, reason: describe(error), sameProvider });
  }
}

/**
 * The worker's sweep: reviews the latest version of draft posts that have none yet, at most
 * `limit` per run. Stops at the first budget refusal: the rest wait for the next run, and only
 * the refused version gets the note.
 */
export async function reviewPendingVersions(deps: ReviewDeps, limit = 10): Promise<number> {
  const pending = await listVersionsToReview(deps.db, deps.brand.id, limit);
  let reviewed = 0;
  for (const target of pending) {
    const status = await reviewVersion(deps, target);
    reviewed++;
    if (status === 'refused') break;
  }
  if (reviewed > 0) deps.log?.(`model review: ${reviewed} version(s)`);
  return reviewed;
}
