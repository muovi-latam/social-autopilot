import type {
  EditableContent,
  PostContent,
  PostDetail,
  Proposal,
  ProposalResponse,
} from '@social-autopilot/core';
import { editableContentSchema } from '@social-autopilot/core';
import { BudgetRefusedError } from '@social-autopilot/llm';
import {
  StoreError,
  acceptProposal,
  addVersion,
  createProposal,
  discardProposal,
  getPost,
  getProposal,
  getSignals,
  notFound,
} from '../store/index.js';
import { checkDraft } from './checks.js';
import type { DrafterDeps, DraftJob } from './drafter.js';
import {
  audienceOf,
  describe,
  draftOne,
  requireTopic,
  resolveModel,
  withLibraryMedia,
} from './drafter.js';
import type { PlatformLimits } from './platformLimits.js';
import { HASHTAG_RE } from './platformLimits.js';
import { DRAFT_PROMPT_VERSION } from './prompt.js';
import { checkQuality } from './quality.js';
import { THREAD_SEPARATOR } from './writePost.js';

/**
 * Editing a post (issue #11), by hand or by instruction.
 *
 * - By hand: the person's words become a new version written by them. The deterministic checks
 *   run again, the version is queued for rendering (trigger of migration 0006) and an approved
 *   or scheduled post goes back to draft (trigger of migration 0001). No model is called, and
 *   nothing ever redrafts a person's edit by itself: its flags are shown for the person to fix.
 * - By instruction: the `draft` model writes a proposal from the latest version and the
 *   instruction, under the `draft` step's budget. Nothing changes until a person accepts it.
 */

const separatorLine = /\n[ \t]*---[ \t]*\n/;

/** The latest version's content with the person's changes; the media plan is kept. */
export function applyEdit(
  base: PostContent,
  edit: EditableContent,
  platform: PostDetail['platform'],
): PostContent {
  const change = editableContentSchema.parse(edit);
  const content: PostContent = structuredClone(base);
  if (change.thread) {
    content.thread = change.thread.map((p) => p.trim());
    content.text = content.thread.join(THREAD_SEPARATOR);
  } else if (change.text !== undefined) {
    content.text = change.text;
    // An X thread edited as one text keeps its parts, split on the `---` lines.
    const parts =
      platform === 'x'
        ? change.text
            .split(separatorLine)
            .map((p) => p.trim())
            .filter(Boolean)
        : [];
    if (parts.length > 1) {
      content.thread = parts;
      content.text = parts.join(THREAD_SEPARATOR);
    } else {
      delete content.thread;
    }
  }
  if (change.title !== undefined) content.title = change.title;
  if (change.slides) content.slides = change.slides;
  if (change.overlay) {
    content.overlay = Object.fromEntries(
      Object.entries(change.overlay).filter(([, v]) => v.trim() !== ''),
    );
  }
  if (change.script) content.script = change.script;
  if (change.firstComment !== undefined) {
    if (change.firstComment.trim()) content.firstComment = change.firstComment.trim();
    else delete content.firstComment;
  }
  const tags = content.text.match(new RegExp(HASHTAG_RE.source, 'gu')) ?? [];
  content.hashtags = [...new Set(tags.map((t) => t.replace(/^#/, '')))];
  return content;
}

function requireLimits(deps: DrafterDeps): PlatformLimits {
  try {
    return deps.limits();
  } catch (error) {
    throw new StoreError('invalid', `the checks cannot run: ${describe(error)}`);
  }
}

async function requirePost(deps: DrafterDeps, postId: string): Promise<PostDetail> {
  const post = await getPost(deps.db, postId);
  if (!post || post.brandId !== deps.brand.id) throw notFound('post', postId);
  if (post.status === 'published') {
    throw new StoreError('conflict', `post ${post.id} is already published`);
  }
  return post;
}

export interface EditRequest {
  postId: string;
  baseVersionId: string;
  content: EditableContent;
  by: string;
}

/**
 * A person's edit as a new version. 409 (`conflict`) when `baseVersionId` is not the latest
 * version: someone else changed the post in the meantime.
 */
export async function editByHand(deps: DrafterDeps, request: EditRequest): Promise<PostDetail> {
  const by = request.by.trim();
  if (!by) throw new StoreError('invalid', 'by is required');
  const post = await requirePost(deps, request.postId);
  const latest = post.versions.at(-1);
  if (!latest) throw new StoreError('invalid', `post ${post.id} has no version`);
  if (latest.id !== request.baseVersionId) {
    throw new StoreError(
      'conflict',
      `the edit was made on an older version; the post is at version ${latest.versionNumber}: reload and edit the latest`,
    );
  }
  const limits = requireLimits(deps);
  const content = applyEdit(latest.content, request.content, post.platform);
  const topic = post.topicId ? await requireTopic(deps, post.topicId) : null;
  const signals = topic ? await getSignals(deps.db, deps.brand.id, topic.signalIds) : [];
  // The library checks of the base version carry over: the media plan did not change.
  const mediaChecks = latest.checks.filter(
    (c) => c.code === 'no_library_match' || c.code === 'library_suggestion',
  );
  const checks = checkDraft({
    platform: post.platform,
    format: post.format,
    content,
    kit: deps.kit,
    limits,
    signals,
  });
  await addVersion(deps.db, {
    postId: post.id,
    baseVersionId: latest.id,
    content,
    templateId: latest.templateId,
    createdBy: by,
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
  const updated = await getPost(deps.db, post.id);
  if (!updated) throw notFound('post', post.id);
  return updated;
}

export interface ProposalRequest {
  postId: string;
  instruction: string;
  by: string;
}

/**
 * The `draft` model's proposal for the latest version, from a plain-language instruction. The
 * proposal is stored; the post does not change. A budget refusal or a failure is returned with
 * its reason, and nothing is stored.
 */
export async function proposeEdit(
  deps: DrafterDeps,
  request: ProposalRequest,
): Promise<ProposalResponse> {
  const instruction = request.instruction.trim();
  const by = request.by.trim();
  if (!instruction || !by) throw new StoreError('invalid', 'instruction and by are required');
  const post = await requirePost(deps, request.postId);
  if (!post.topicId) throw new StoreError('invalid', `post ${post.id} has no topic to draft from`);
  const latest = post.versions.at(-1);
  if (!latest) throw new StoreError('invalid', `post ${post.id} has no version`);
  const topic = await requireTopic(deps, post.topicId);
  const failed = (reason: string, status: 'failed' | 'refused' = 'failed'): ProposalResponse => {
    deps.log?.(`proposal for ${post.id}: ${status} (${reason})`);
    return { status, proposal: null, reason };
  };

  const { model, problem } = resolveModel(deps);
  if (!model) return failed(problem ?? 'no model');
  let limits: PlatformLimits;
  try {
    limits = deps.limits();
  } catch (error) {
    return failed(describe(error));
  }
  const signals = await getSignals(deps.db, deps.brand.id, topic.signalIds);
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
    const proposal: Proposal = await createProposal(deps.db, {
      brandId: deps.brand.id,
      postId: post.id,
      baseVersionId: latest.id,
      instruction,
      requestedBy: by,
      content: drafted.content,
      templateId: drafted.templateId,
      checks: drafted.checks,
      quality: drafted.quality,
      generation: {
        promptVersion: DRAFT_PROMPT_VERSION,
        model: `${model.provider}/${model.model}`,
        draftRunId: null,
        attempts: drafted.attempts,
        retried: drafted.retried,
        requestedBy: by,
        redraftedFor: drafted.redraftedFor,
      },
    });
    return { status: 'proposed', proposal, reason: null };
  } catch (error) {
    if (error instanceof BudgetRefusedError) {
      return failed(`${error.reason}: ${error.message}`, 'refused');
    }
    return failed(describe(error));
  }
}

/** Accepts a proposal of one of the brand's posts: a new version; 409 when it is stale. */
export async function acceptProposalOf(
  deps: DrafterDeps,
  request: { proposalId: string; by: string },
): Promise<{ proposal: Proposal; post: PostDetail }> {
  const existing = await getProposal(deps.db, request.proposalId);
  const owner = existing ? await getPost(deps.db, existing.postId) : null;
  if (!existing || !owner || owner.brandId !== deps.brand.id) {
    throw notFound('proposal', request.proposalId);
  }
  const { proposal } = await acceptProposal(deps.db, request);
  const post = await getPost(deps.db, proposal.postId);
  if (!post || post.brandId !== deps.brand.id) throw notFound('post', proposal.postId);
  return { proposal, post };
}

/** Discards a proposal of one of the brand's posts: nothing else changes. */
export async function discardProposalOf(
  deps: DrafterDeps,
  request: { proposalId: string; by: string },
): Promise<Proposal> {
  const existing = await getProposal(deps.db, request.proposalId);
  const post = existing ? await getPost(deps.db, existing.postId) : null;
  if (!existing || !post || post.brandId !== deps.brand.id) {
    throw notFound('proposal', request.proposalId);
  }
  return discardProposal(deps.db, request);
}
