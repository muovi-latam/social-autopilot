import type { DraftRun, Platform, PostContent, PostDetail } from '@social-autopilot/core';
import {
  StoreError,
  addVersion,
  createPost,
  finishDraftRun,
  getPost,
  getSignals,
  listPostsForTopics,
  notFound,
  startDraftRun,
} from '../store/index.js';
import { checkDraft } from './checks.js';
import type { DraftJob, DrafterDeps, Drafted } from './drafter.js';
import { describe, requireTopic, topicPlatforms, withLibraryMedia } from './drafter.js';
import type { PlatformLimits } from './platformLimits.js';
import { postFormatFor, templatesFor } from './prompt.js';
import type { WritePostContext } from './writePost.js';
import { toContent, writePostSchema } from './writePost.js';

/**
 * Drafts written by the company's own assistant (issue #45: Claude, through the MCP server).
 * The assistant hands in the same fields the `draft` model hands in through `write_post`, and
 * they go through the same pipeline from there: the same zod schema, `toContent`, the library
 * media, every deterministic check and quality check, a version (render queued by the database,
 * the `check` model's opinion by the worker). Only the model call is missing: no provider is
 * called, so this works with no AI key. The version is recorded as created by `assistant`, with
 * a draft run whose model is `assistant`.
 *
 * Unlike the drafter, nothing is sent back automatically: the checks are returned and the
 * assistant revises (a new version), or a person edits.
 */

export const ASSISTANT = 'assistant';
export const ASSISTANT_PROMPT_VERSION = 'assistant.v1';

/** The input could not be used: every problem, by field, for the assistant to fix. */
export class DraftInputError extends StoreError {
  constructor(readonly issues: string[]) {
    super('invalid', `the draft was not accepted: ${issues.join('; ')}`, { issues });
    this.name = 'DraftInputError';
  }
}

function limitsOf(deps: DrafterDeps): PlatformLimits {
  try {
    return deps.limits();
  } catch (error) {
    throw new StoreError('invalid', `the checks cannot run: ${describe(error)}`);
  }
}

/** Validates the assistant's fields with the `write_post` schema of this post's context. */
export function parseAssistantDraft(
  deps: Pick<DrafterDeps, 'kit' | 'generation'>,
  platform: Platform,
  format: PostDetail['format'],
  draft: unknown,
): { content: PostContent; context: WritePostContext } {
  const context: WritePostContext = {
    platform,
    format,
    templateIds: templatesFor(deps.kit, platform, format).map((t) => t.id),
    generation: deps.generation,
  };
  const parsed = writePostSchema(context).safeParse(draft);
  if (!parsed.success) {
    throw new DraftInputError(
      parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return { content: toContent(parsed.data, context), context };
}

async function checked(deps: DrafterDeps, job: DraftJob, content: PostContent): Promise<Drafted> {
  const checks = checkDraft({
    platform: job.platform,
    format: job.format,
    content,
    kit: deps.kit,
    limits: job.limits,
    signals: job.signals,
  });
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const drafted: Drafted = {
    content,
    templateId: content.mediaPlan?.templateId ?? null,
    checks,
    quality: [],
    attempts: [{ at, error: null, hardLimitViolations: checks.filter((c) => c.hardLimit).length }],
    retried: false,
    redraftedFor: [],
  };
  return withLibraryMedia(deps, job, drafted);
}

const generationOf = (run: DraftRun, drafted: Drafted) => ({
  promptVersion: ASSISTANT_PROMPT_VERSION,
  model: ASSISTANT,
  draftRunId: run.id,
  attempts: drafted.attempts,
  retried: false,
  requestedBy: ASSISTANT,
  redraftedFor: [],
});

export interface AssistantDraftRequest {
  topicId: string;
  platform: Platform;
  draft: unknown;
}

/** The first version of one platform's post of an approved topic, written by the assistant. */
export async function submitAssistantDraft(
  deps: DrafterDeps,
  request: AssistantDraftRequest,
): Promise<PostDetail> {
  const { db } = deps;
  const topic = await requireTopic(deps, request.topicId);
  if (topic.status !== 'approved' && topic.status !== 'drafted') {
    throw new StoreError(
      'not_approved',
      `topic ${topic.id} is ${topic.status}; a person approves it on the Topics page before it is drafted`,
    );
  }
  const platforms = topicPlatforms(topic, deps.kit);
  if (!platforms.includes(request.platform)) {
    throw new StoreError(
      'invalid',
      `topic ${topic.id} is not planned for ${request.platform}; its platforms: ${platforms.join(', ') || '(none)'}`,
    );
  }
  const existing = (await listPostsForTopics(db, [topic.id])).find(
    (p) => p.platform === request.platform,
  );
  if (existing) {
    throw new StoreError(
      'conflict',
      `topic ${topic.id} already has a ${request.platform} post (${existing.id}); use revise_post`,
      { postId: existing.id },
    );
  }
  const format = postFormatFor(request.platform, topic.format);
  const { content } = parseAssistantDraft(deps, request.platform, format, request.draft);
  const limits = limitsOf(deps);
  const signals = await getSignals(db, deps.brand.id, topic.signalIds);
  const job: DraftJob = { topic, platform: request.platform, format, signals, limits };
  const drafted = await checked(deps, job, content);

  const run = await startDraftRun(db, {
    brandId: deps.brand.id,
    topicId: topic.id,
    kind: 'draft',
    trigger: 'api',
    promptVersion: ASSISTANT_PROMPT_VERSION,
    model: ASSISTANT,
  });
  try {
    const post = await createPost(db, {
      topicId: topic.id,
      platform: request.platform,
      format,
      content: drafted.content,
      templateId: drafted.templateId,
      createdBy: ASSISTANT,
      checks: drafted.checks,
      quality: drafted.quality,
      generation: generationOf(run, drafted),
    });
    await finishDraftRun(db, run.id, {
      status: 'succeeded',
      reason: null,
      platforms: [{ platform: request.platform, status: 'drafted', postId: post.id, reason: null }],
    });
    const detail = await getPost(db, post.id);
    if (!detail) throw notFound('post', post.id);
    return detail;
  } catch (error) {
    await finishDraftRun(db, run.id, {
      status: 'failed',
      reason: describe(error),
      platforms: [
        { platform: request.platform, status: 'failed', postId: null, reason: describe(error) },
      ],
    });
    throw error;
  }
}

export interface AssistantReviseRequest {
  postId: string;
  /** The version the revision was written on; refused when the post moved on. */
  baseVersionId?: string | undefined;
  draft: unknown;
  /** What changed and why, stored as the version's instruction. */
  note: string;
}

/** A new version of a post from the assistant's revised text: the same pipeline. */
export async function reviseAssistantDraft(
  deps: DrafterDeps,
  request: AssistantReviseRequest,
): Promise<PostDetail> {
  const { db } = deps;
  const note = request.note.trim();
  if (!note) throw new StoreError('invalid', 'note: say what changed');
  const post = await getPost(db, request.postId);
  if (!post || post.brandId !== deps.brand.id) throw notFound('post', request.postId);
  if (post.status === 'published') {
    throw new StoreError('conflict', `post ${post.id} is already published`);
  }
  if (!post.topicId) throw new StoreError('invalid', `post ${post.id} has no topic`);
  const latest = post.versions.at(-1);
  if (!latest) throw new StoreError('invalid', `post ${post.id} has no version`);
  if (request.baseVersionId && request.baseVersionId !== latest.id) {
    throw new StoreError(
      'conflict',
      `the post is at version ${latest.versionNumber} (${latest.id}); read it again and revise the latest`,
    );
  }
  const topic = await requireTopic(deps, post.topicId);
  const { content } = parseAssistantDraft(deps, post.platform, post.format, request.draft);
  const limits = limitsOf(deps);
  const signals = await getSignals(db, deps.brand.id, topic.signalIds);
  const job: DraftJob = {
    topic,
    platform: post.platform,
    format: post.format,
    signals,
    limits,
    previous: { content: latest.content, templateId: latest.templateId, instruction: note },
  };
  const drafted = await checked(deps, job, content);
  const run = await startDraftRun(db, {
    brandId: deps.brand.id,
    topicId: topic.id,
    postId: post.id,
    kind: 'redraft',
    trigger: 'api',
    promptVersion: ASSISTANT_PROMPT_VERSION,
    model: ASSISTANT,
  });
  try {
    await addVersion(db, {
      postId: post.id,
      baseVersionId: latest.id,
      content: drafted.content,
      templateId: drafted.templateId,
      createdBy: ASSISTANT,
      instruction: note,
      checks: drafted.checks,
      quality: drafted.quality,
      generation: generationOf(run, drafted),
    });
    await finishDraftRun(db, run.id, {
      status: 'succeeded',
      reason: null,
      platforms: [{ platform: post.platform, status: 'drafted', postId: post.id, reason: null }],
    });
  } catch (error) {
    await finishDraftRun(db, run.id, {
      status: 'failed',
      reason: describe(error),
      platforms: [
        { platform: post.platform, status: 'failed', postId: post.id, reason: describe(error) },
      ],
    });
    throw error;
  }
  const updated = await getPost(db, post.id);
  if (!updated) throw notFound('post', post.id);
  return updated;
}
