import type { Kysely } from 'kysely';
import type {
  Audience,
  BrandKit,
  DraftAttempt,
  DraftCheck,
  DraftGeneration,
  DraftRun,
  DraftRunPlatform,
  Platform,
  PostContent,
  PostDetail,
  PostFormat,
  QualityCheck,
  Signal,
  Topic,
} from '@social-autopilot/core';
import { plannedTopicPayloadSchema } from '@social-autopilot/core';
import type { Message, TextModel, ToolCall } from '@social-autopilot/llm';
import {
  AuthError,
  BudgetRefusedError,
  ModelConfigError,
  QuotaError,
  UnpricedModelError,
} from '@social-autopilot/llm';
import type { Database } from '../db/types.js';
import {
  StoreError,
  addVersion,
  createPost,
  finishDraftRun,
  getPost,
  getSignals,
  getTopic,
  listPostsForTopics,
  listTopicsToDraft,
  notFound,
  startDraftRun,
} from '../store/index.js';
import { checkDraft, disclosureConditions, withoutAiDisclosure } from './checks.js';
import { checkQuality } from './quality.js';
import { libraryOverview, resolveMediaPlan, slotKindFor, usableItem } from './mediaPlan.js';
import type { PlatformLimits } from './platformLimits.js';
import {
  DRAFT_PROMPT_VERSION,
  buildDraftUserMessage,
  loadDraftSystemPrompt,
  postFormatFor,
  templatesFor,
} from './prompt.js';
import type { MediaGeneration, WritePostContext } from './writePost.js';
import {
  WRITE_POST_TOOL,
  canGenerate,
  toContent,
  writePostSchema,
  writePostTool,
} from './writePost.js';

/**
 * The drafter (issue #8, docs/design.md §1 step 4): one post per platform for an approved topic,
 * through the `draft` model and the `write_post` tool, and a new version of a post from a
 * person's instruction. Every draft is checked right away (checks.ts); a draft that breaks a
 * hard platform limit is sent back once with the problems, and a second miss is stored with
 * its flags, never trimmed. Only the media plan is stored: nothing is rendered or generated.
 *
 * Every run is recorded in draft_runs. A budget refusal is recorded as `refused` with its
 * reason and stops the run: the platforms not drafted yet are skipped, nothing is thrown.
 */

const MAX_ATTEMPTS = 2;
const MAX_OUTPUT_TOKENS = 4096;
const DEADLINE_MS = 120_000;
/** Who a drafted version is recorded as created by. */
export const DRAFTER = 'drafter';

export interface DrafterDeps {
  db: Kysely<Database>;
  brand: { id: string; name: string };
  kit: BrandKit;
  /** The platform limits (skills/_lib/platforms.json); throws when they could not be loaded. */
  limits: () => PlatformLimits;
  /** The `draft` step's model; throws a ModelConfigError when the step has none. */
  model: () => TextModel;
  /**
   * What the `image` and `video` steps can make (models.yaml). Every draft, redraft and
   * proposal is written under it: with a step off, `generate` is not an allowed slot source.
   */
  generation: MediaGeneration;
  /** Library items used by another topic's post within this many days are not picked again. */
  mediaReuseDays?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Errors a second attempt cannot fix. */
const isPermanent = (error: unknown) =>
  error instanceof ModelConfigError ||
  error instanceof UnpricedModelError ||
  error instanceof AuthError ||
  error instanceof QuotaError;

/** The tool output could not be used; carries the call so the retry can say what was wrong. */
class DraftOutputError extends Error {
  constructor(
    message: string,
    readonly call?: ToolCall,
  ) {
    super(message);
    this.name = 'DraftOutputError';
  }
}

export interface Drafted {
  content: PostContent;
  templateId: string | null;
  checks: DraftCheck[];
  quality: QualityCheck[];
  attempts: DraftAttempt[];
  retried: boolean;
  /** The check codes that sent the first draft back (the one automatic redraft). */
  redraftedFor: string[];
}

/**
 * Problems a redraft can fix: a hard platform or template limit, a brand rule (banned words and
 * claims, names, topics, contact data), a missing disclosure or one for AI media the post does
 * not have, a placeholder. A draft with any of
 * them is sent back to the model once, automatically, with the problems; a second miss is kept
 * and flagged (and blocks approval). Figures and quotes are not sent back: a model asked to
 * "fix" a figure tends to invent another one; a person checks them.
 */
export const REDRAFT_FIXABLE = [
  'brand_rule',
  'missing_disclosure',
  'unneeded_disclosure',
  'placeholder',
] as const;
export const redraftFixable = (check: DraftCheck) =>
  check.hardLimit || (REDRAFT_FIXABLE as readonly string[]).includes(check.code);

function problemsHeading(checks: DraftCheck[]) {
  const hard = checks.some((c) => c.hardLimit);
  const rules = checks.some((c) => !c.hardLimit);
  if (hard && rules) return 'breaks hard limits and the brand rules';
  return hard ? 'breaks hard limits' : 'breaks the brand rules';
}

/** What one platform's draft needs, apart from the model. */
export interface DraftJob {
  topic: Topic;
  platform: Platform;
  format: PostFormat;
  signals: Signal[];
  limits: PlatformLimits;
  previous?: { content: PostContent; templateId: string | null; instruction: string };
}

export const audienceOf = (kit: BrandKit, topic: Topic): Audience | null =>
  kit.audiences.find((a) => a.id === topic.audience) ?? null;

/** The problems that sent a draft back, as the model reads them. */
const feedbackFor = (checks: DraftCheck[]) =>
  checks
    .filter(redraftFixable)
    .map((c) => `- ${c.where}: ${c.message}${c.match ? ` ("${c.match}")` : ''}`)
    .join('\n');

/**
 * Drafts one post on one platform: up to two model calls. The second call happens when the
 * first output was unusable, the call failed in a way a retry can fix, or the draft broke a
 * hard limit (then with the problems as feedback). Throws BudgetRefusedError and permanent
 * errors as they are; returns the last usable draft otherwise.
 */
export async function draftOne(
  deps: DrafterDeps,
  model: TextModel,
  job: DraftJob,
): Promise<Drafted> {
  const now = deps.now ?? (() => new Date());
  const templates = templatesFor(deps.kit, job.platform, job.format);
  const context: WritePostContext = {
    platform: job.platform,
    format: job.format,
    templateIds: templates.map((t) => t.id),
    generation: deps.generation,
  };
  const audience = audienceOf(deps.kit, job.topic);
  const system = await loadDraftSystemPrompt(job.platform);
  const library = await libraryOverview(deps.db, deps.brand.id, job.format);
  const user = buildDraftUserMessage({
    brandName: deps.brand.name,
    kit: deps.kit,
    topic: job.topic,
    audience,
    platform: job.platform,
    format: job.format,
    signals: job.signals,
    limits: job.limits,
    media: {
      generate: canGenerate(job.format, deps.generation),
      library: library.items,
      libraryTotal: library.total,
    },
    ...(job.previous ? { previous: job.previous } : {}),
  });
  const tool = writePostTool(context);
  const schema = writePostSchema(context);

  const attempts: DraftAttempt[] = [];
  let messages: Message[] = [{ role: 'user', content: user }];
  let best: Drafted | null = null;
  let redraftedFor: string[] = [];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const at = now().toISOString();
    let call: ToolCall | undefined;
    try {
      const result = await model.generate({
        system,
        messages,
        tools: [tool],
        toolChoice: { name: WRITE_POST_TOOL },
        maxTokens: MAX_OUTPUT_TOKENS,
        deadlineMs: DEADLINE_MS,
      });
      call = result.toolCalls?.find((c) => c.name === WRITE_POST_TOOL);
      if (!call) {
        throw new DraftOutputError(
          `the model did not call ${WRITE_POST_TOOL} (stop reason: ${result.stopReason})`,
        );
      }
      if (result.stopReason === 'max_tokens') {
        throw new DraftOutputError('the output was cut off at the token limit', call);
      }
      const parsed = schema.safeParse(call.input);
      if (!parsed.success) {
        const problems = parsed.error.issues
          .slice(0, 10)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        throw new DraftOutputError(`invalid ${WRITE_POST_TOOL} input: ${problems}`, call);
      }
      const content = toContent(parsed.data, context);
      const checks = checkDraft({
        platform: job.platform,
        format: job.format,
        content,
        kit: deps.kit,
        limits: job.limits,
        signals: job.signals,
      });
      const hard = checks.filter((c) => c.hardLimit);
      const fixable = checks.filter(redraftFixable);
      attempts.push({ at, error: null, hardLimitViolations: hard.length });
      best = {
        content,
        templateId: content.mediaPlan?.templateId ?? null,
        checks,
        quality: [],
        attempts,
        retried: attempt > 1,
        redraftedFor,
      };
      if (fixable.length === 0 || attempt === MAX_ATTEMPTS) return best;
      redraftedFor = [...new Set(fixable.map((c) => c.code))];
      messages = [
        { role: 'user', content: user },
        { role: 'assistant', toolCalls: [call] },
        {
          role: 'tool',
          toolCallId: call.id,
          name: WRITE_POST_TOOL,
          content:
            `Not accepted: the draft ${problemsHeading(fixable)}:\n${feedbackFor(checks)}\n` +
            `Call ${WRITE_POST_TOOL} again with every problem fixed. Do not cut a sentence in ` +
            'half: rewrite it shorter.',
        },
      ];
    } catch (error) {
      if (error instanceof BudgetRefusedError) throw error;
      attempts.push({ at, error: describe(error), hardLimitViolations: 0 });
      if (isPermanent(error) || attempt === MAX_ATTEMPTS) {
        if (best) return { ...best, attempts, retried: true, redraftedFor };
        throw error;
      }
      messages =
        error instanceof DraftOutputError && error.call
          ? [
              { role: 'user', content: user },
              { role: 'assistant', toolCalls: [error.call] },
              {
                role: 'tool',
                toolCallId: error.call.id,
                name: WRITE_POST_TOOL,
                content: `Not accepted: ${error.message}. Call ${WRITE_POST_TOOL} again with every problem fixed.`,
              },
            ]
          : [{ role: 'user', content: user }];
    }
  }
  if (best) return best;
  throw new Error('no usable draft');
}

/**
 * Fills the draft's `library` slots from the brand's library (mediaPlan.ts) before the version
 * is written, and runs the checks again on the final content: a library item that was itself
 * AI-generated needs the disclosure too.
 */
export async function withLibraryMedia(
  deps: DrafterDeps,
  job: DraftJob,
  drafted: Drafted,
): Promise<Drafted> {
  const { content, checks: mediaChecks } = await resolveMediaPlan(deps.db, {
    brandId: deps.brand.id,
    topicId: job.topic.id,
    format: job.format,
    content: drafted.content,
    previous: job.previous?.content.mediaPlan,
    ...(deps.mediaReuseDays !== undefined ? { reuseDays: deps.mediaReuseDays } : {}),
    ...(deps.now ? { now: deps.now() } : {}),
  });
  const checks = checkDraft({
    platform: job.platform,
    format: job.format,
    content,
    kit: deps.kit,
    limits: job.limits,
    signals: job.signals,
  });
  const quality = checkQuality({
    platform: job.platform,
    format: job.format,
    content,
    kit: deps.kit,
    limits: job.limits,
    audience: audienceOf(deps.kit, job.topic),
  });
  return { ...drafted, content, checks: [...checks, ...mediaChecks], quality };
}

/** The platforms a topic is drafted for: its own list, or its audience's platforms. */
export function topicPlatforms(topic: Topic, kit: BrandKit): Platform[] {
  const payload = plannedTopicPayloadSchema.safeParse(topic.payload);
  const listed = payload.success ? payload.data.platforms : [];
  if (listed.length > 0) return [...new Set(listed)];
  return kit.audiences.find((a) => a.id === topic.audience)?.platforms ?? [];
}

function generation(
  run: DraftRun,
  drafted: Drafted,
  requestedBy: string | null = null,
): DraftGeneration {
  return {
    promptVersion: run.promptVersion,
    model: run.model,
    draftRunId: run.id,
    attempts: drafted.attempts,
    retried: drafted.retried,
    requestedBy,
    redraftedFor: drafted.redraftedFor,
  };
}

/** The model, or why the `draft` step has none. */
export function resolveModel(deps: DrafterDeps): {
  model: TextModel | null;
  problem: string | null;
} {
  try {
    return { model: deps.model(), problem: null };
  } catch (error) {
    return { model: null, problem: describe(error) };
  }
}

export async function requireTopic(deps: DrafterDeps, topicId: string): Promise<Topic> {
  const topic = await getTopic(deps.db, topicId);
  if (!topic || topic.brandId !== deps.brand.id) throw notFound('topic', topicId);
  return topic;
}

export interface DraftTopicRequest {
  topicId: string;
  trigger: DraftRun['trigger'];
}

/**
 * Drafts every platform of an approved topic that has no post yet. Refused with a StoreError
 * (no run recorded) when the topic is not approved or every platform already has its post.
 */
export async function draftTopic(deps: DrafterDeps, request: DraftTopicRequest): Promise<DraftRun> {
  const { db } = deps;
  const topic = await requireTopic(deps, request.topicId);
  if (topic.status !== 'approved' && topic.status !== 'drafted') {
    throw new StoreError(
      'not_approved',
      `topic ${topic.id} is ${topic.status}; only approved topics are drafted`,
    );
  }
  const existing = await listPostsForTopics(db, [topic.id]);
  const platforms = topicPlatforms(topic, deps.kit);
  const todo = platforms.filter((p) => !existing.some((post) => post.platform === p));
  if (platforms.length > 0 && todo.length === 0) {
    throw new StoreError(
      'conflict',
      `topic ${topic.id} already has a draft for every platform; redraft a post instead`,
    );
  }

  const { model, problem } = resolveModel(deps);
  const run = await startDraftRun(db, {
    brandId: deps.brand.id,
    topicId: topic.id,
    kind: 'draft',
    trigger: request.trigger,
    promptVersion: DRAFT_PROMPT_VERSION,
    model: model ? `${model.provider}/${model.model}` : null,
  });
  const finish = async (
    status: Exclude<DraftRun['status'], 'running'>,
    reason: string | null,
    outcomes: DraftRunPlatform[],
  ) => {
    const finished = await finishDraftRun(db, run.id, { status, reason, platforms: outcomes });
    deps.log?.(`draft ${topic.id}: ${finished.status}${reason ? ` (${reason})` : ''}`);
    return finished;
  };
  const skippedAll = (status: DraftRunPlatform['status'], reason: string) =>
    todo.map((platform) => ({ platform, status, postId: null, reason }));

  if (todo.length === 0) {
    return finish('failed', 'the topic lists no platform and its audience has none', []);
  }
  if (!model) return finish('failed', problem, skippedAll('failed', problem ?? 'no model'));
  let limits: PlatformLimits;
  try {
    limits = deps.limits();
  } catch (error) {
    return finish('failed', describe(error), skippedAll('failed', describe(error)));
  }

  const signals = await getSignals(db, deps.brand.id, topic.signalIds);
  const outcomes: DraftRunPlatform[] = [];
  let refusal: string | null = null;
  for (const platform of todo) {
    if (refusal) {
      outcomes.push({ platform, status: 'skipped', postId: null, reason: 'budget refused' });
      continue;
    }
    const format = postFormatFor(platform, topic.format);
    try {
      const job: DraftJob = { topic, platform, format, signals, limits };
      const drafted = await withLibraryMedia(deps, job, await draftOne(deps, model, job));
      const post = await createPost(db, {
        topicId: topic.id,
        platform,
        format,
        content: drafted.content,
        templateId: drafted.templateId,
        createdBy: DRAFTER,
        checks: drafted.checks,
        quality: drafted.quality,
        generation: generation(run, drafted),
      });
      outcomes.push({ platform, status: 'drafted', postId: post.id, reason: null });
    } catch (error) {
      if (error instanceof BudgetRefusedError) {
        refusal = `${error.reason}: ${error.message}`;
        outcomes.push({ platform, status: 'refused', postId: null, reason: refusal });
        continue;
      }
      outcomes.push({ platform, status: 'failed', postId: null, reason: describe(error) });
    }
  }

  const drafted = outcomes.filter((o) => o.status === 'drafted').length;
  const problems = outcomes
    .filter((o) => o.status === 'failed' || o.status === 'refused')
    .map((o) => `${o.platform}: ${o.reason}`);
  if (drafted === outcomes.length) return finish('succeeded', null, outcomes);
  if (drafted > 0) return finish('partial', problems.join('; '), outcomes);
  if (refusal) return finish('refused', refusal, outcomes);
  return finish('failed', problems.join('; ') || 'nothing drafted', outcomes);
}

export interface RedraftRequest {
  postId: string;
  instruction: string;
  requestedBy: string;
}

/**
 * A new version of a post from a person's instruction. The instruction is stored on the
 * version; the new version sends an approved post back to draft (the trigger in migration
 * 0001). A budget refusal or a failure is recorded on the run and returned, never thrown.
 */
export async function redraftPost(
  deps: DrafterDeps,
  request: RedraftRequest,
): Promise<{ run: DraftRun; post: PostDetail | null }> {
  const { db } = deps;
  const instruction = request.instruction.trim();
  const requestedBy = request.requestedBy.trim();
  if (!instruction || !requestedBy) {
    throw new StoreError('invalid', 'instruction and requestedBy are required');
  }
  const post = await getPost(db, request.postId);
  if (!post || post.brandId !== deps.brand.id) throw notFound('post', request.postId);
  if (post.status === 'published') {
    throw new StoreError('conflict', `post ${post.id} is already published`);
  }
  if (!post.topicId) throw new StoreError('invalid', `post ${post.id} has no topic to draft from`);
  const latest = post.versions.at(-1);
  if (!latest) throw new StoreError('invalid', `post ${post.id} has no version`);
  const topic = await requireTopic(deps, post.topicId);

  const { model, problem } = resolveModel(deps);
  const run = await startDraftRun(db, {
    brandId: deps.brand.id,
    topicId: topic.id,
    postId: post.id,
    kind: 'redraft',
    trigger: 'api',
    promptVersion: DRAFT_PROMPT_VERSION,
    model: model ? `${model.provider}/${model.model}` : null,
  });
  const finish = async (
    status: Exclude<DraftRun['status'], 'running'>,
    outcome: DraftRunPlatform,
    updated: PostDetail | null,
  ) => {
    const finished = await finishDraftRun(db, run.id, {
      status,
      reason: outcome.reason,
      platforms: [outcome],
    });
    deps.log?.(`redraft ${post.id}: ${finished.status}`);
    return { run: finished, post: updated };
  };
  const failed = (reason: string, status: 'failed' | 'refused' = 'failed') =>
    finish(status, { platform: post.platform, status, postId: post.id, reason }, null);

  if (!model) return failed(problem ?? 'no model');
  let limits: PlatformLimits;
  try {
    limits = deps.limits();
  } catch (error) {
    return failed(describe(error));
  }
  const signals = await getSignals(db, deps.brand.id, topic.signalIds);
  try {
    const job: DraftJob = {
      topic,
      platform: post.platform,
      format: post.format,
      signals,
      limits,
      previous: { content: latest.content, templateId: latest.templateId, instruction },
    };
    const drafted = await withLibraryMedia(deps, job, await draftOne(deps, model, job));
    await addVersion(db, {
      postId: post.id,
      content: drafted.content,
      templateId: drafted.templateId,
      createdBy: DRAFTER,
      instruction,
      checks: drafted.checks,
      quality: drafted.quality,
      generation: generation(run, drafted, requestedBy),
    });
    return finish(
      'succeeded',
      { platform: post.platform, status: 'drafted', postId: post.id, reason: null },
      await getPost(db, post.id),
    );
  } catch (error) {
    if (error instanceof BudgetRefusedError) {
      return failed(`${error.reason}: ${error.message}`, 'refused');
    }
    return failed(describe(error));
  }
}

/**
 * The worker's sweep: drafts every approved topic of this week on that has never been tried.
 * One topic's failure does not stop the others.
 */
export async function draftApprovedTopics(
  deps: DrafterDeps,
  fromWeek: string,
): Promise<DraftRun[]> {
  const ids = await listTopicsToDraft(deps.db, deps.brand.id, fromWeek);
  const runs: DraftRun[] = [];
  for (const topicId of ids) {
    try {
      runs.push(await draftTopic(deps, { topicId, trigger: 'schedule' }));
    } catch (error) {
      deps.log?.(`draft ${topicId}: skipped, ${describe(error)}`);
    }
  }
  return runs;
}

export interface SwapSlotRequest {
  postId: string;
  slotIndex: number;
  mediaId: string;
  requestedBy: string;
}

/**
 * A person puts a library item in one slot of a post's media plan. No model is called: the
 * latest version is copied with the slot pointing at the item, the checks run again, and the
 * copy is stored as a new version by that person (an approved post goes back to draft, like any
 * edit). A dedicated path rather than a redraft, because a redraft asks the model to rewrite the
 * text and costs model credit, and a swap must change nothing but the picture.
 */
export async function swapSlotMedia(
  deps: DrafterDeps,
  request: SwapSlotRequest,
): Promise<PostDetail> {
  const { db } = deps;
  const requestedBy = request.requestedBy.trim();
  if (!requestedBy) throw new StoreError('invalid', 'requestedBy is required');
  const post = await getPost(db, request.postId);
  if (!post || post.brandId !== deps.brand.id) throw notFound('post', request.postId);
  if (post.status === 'published') {
    throw new StoreError('conflict', `post ${post.id} is already published`);
  }
  const latest = post.versions.at(-1);
  const plan = latest?.content.mediaPlan;
  const slot = plan?.slots[request.slotIndex];
  if (!latest || !plan || !slot) {
    throw new StoreError('invalid', `post ${post.id} has no media slot ${request.slotIndex}`);
  }
  const item = await usableItem(db, deps.brand.id, request.mediaId, post.format);
  if (!item) {
    const kind = slotKindFor(post.format);
    throw new StoreError(
      'invalid',
      `media item ${request.mediaId} cannot go in this post: it must belong to the brand, not be ` +
        `deleted, have consent recorded when people are visible${kind ? ` and be an ${kind}` : ''}`,
    );
  }
  let limits: PlatformLimits;
  try {
    limits = deps.limits();
  } catch (error) {
    throw new StoreError('invalid', `the checks cannot run: ${describe(error)}`);
  }
  const slots = plan.slots.map((s, i) =>
    i === request.slotIndex
      ? {
          ...s,
          source: 'library' as const,
          prompt: null,
          alt: item.alt ?? s.alt,
          resolved: {
            mediaId: item.id,
            kind: item.kind,
            source: item.source,
            score: null,
            chosenBy: requestedBy,
          },
        }
      : s,
  );
  const topic = post.topicId ? await requireTopic(deps, post.topicId) : null;
  const signals = topic ? await getSignals(db, deps.brand.id, topic.signalIds) : [];
  const resolved = await resolveMediaPlan(db, {
    brandId: deps.brand.id,
    topicId: post.topicId,
    format: post.format,
    content: { ...latest.content, mediaPlan: { ...plan, slots } },
    ...(deps.mediaReuseDays !== undefined ? { reuseDays: deps.mediaReuseDays } : {}),
    ...(deps.now ? { now: deps.now() } : {}),
  });
  const mediaChecks = resolved.checks;
  // The swap took out the last AI picture: the AI label the drafter wrote for it goes too (only
  // the kit's exact words; anything else stays and is flagged `unneeded_disclosure`).
  const wasAi = disclosureConditions(post.format, latest.content).length > 0;
  const isAi = disclosureConditions(post.format, resolved.content).length > 0;
  const content =
    wasAi && !isAi ? withoutAiDisclosure(resolved.content, deps.kit) : resolved.content;
  const checks = checkDraft({
    platform: post.platform,
    format: post.format,
    content,
    kit: deps.kit,
    limits,
    signals,
  });
  await addVersion(db, {
    postId: post.id,
    content,
    templateId: latest.templateId,
    createdBy: requestedBy,
    instruction: `Use library item ${item.id} in slot "${slot.slot}"`,
    checks: [...checks, ...mediaChecks],
    quality: checkQuality({
      platform: post.platform,
      format: post.format,
      content,
      kit: deps.kit,
      limits,
      audience: topic ? audienceOf(deps.kit, topic) : null,
    }),
  });
  const updated = await getPost(db, post.id);
  if (!updated) throw notFound('post', post.id);
  return updated;
}
