import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  ApprovalResponse,
  CalendarResponse,
  PostDetail,
  Proposal,
  ProposalAcceptResponse,
  ProposalListResponse,
  ProposalResponse,
} from '@social-autopilot/core';
import {
  approveBodySchema,
  calendarQuerySchema,
  editContentBodySchema,
  proposalDecisionBodySchema,
  proposalRequestBodySchema,
  rejectBodySchema,
  scheduleBodySchema,
  unscheduleBodySchema,
} from '@social-autopilot/core';
import type { CalendarRange } from '../store/calendar.js';
import type { CalendarEntry } from '@social-autopilot/core';
import { StoreError } from '../store/errors.js';
import type { EditRequest, ProposalRequest } from '../drafts/editing.js';

/**
 * The calendar and the approval gate (issue #11). The gate has no switch: an approval is refused
 * while a blocking check stands (store/posts.ts `approveVersion`, and the trigger of migration
 * 0007 under it), an older version cannot be approved, and only an approved latest version can
 * be scheduled (trigger of migration 0001).
 *
 * TODO(auth): `approvedBy` / `by` are taken from the body as given, like every name in this API.
 */
export interface CalendarRoutesDeps {
  timeZone: string;
  brandId: string;
  list(range: CalendarRange): Promise<CalendarEntry[]>;
  getPost(postId: string): Promise<PostDetail | null>;
  approve(input: {
    postVersionId: string;
    approver: string;
    acknowledgements: string[];
    note?: string | undefined;
  }): Promise<void>;
  reject(input: { postVersionId: string; approver: string; note: string }): Promise<void>;
  schedule(postId: string, at: string): Promise<PostDetail>;
  unschedule(postId: string): Promise<PostDetail>;
  edit(request: EditRequest): Promise<PostDetail>;
  propose(request: ProposalRequest): Promise<ProposalResponse>;
  listProposals(postId: string): Promise<Proposal[]>;
  accept(request: {
    proposalId: string;
    by: string;
  }): Promise<{ proposal: Proposal; post: PostDetail }>;
  discard(request: { proposalId: string; by: string }): Promise<Proposal>;
}

const idParamsSchema = z.object({ id: z.string().uuid() });

export function registerCalendarRoutes(app: FastifyInstance, deps: CalendarRoutesDeps): void {
  const requirePost = async (id: string) => {
    const post = await deps.getPost(id);
    if (!post || post.brandId !== deps.brandId)
      throw new StoreError('not_found', `post ${id} not found`);
    return post;
  };
  /** The version must be one of the post's: a version id from another post is a 404. */
  const requireVersionOf = async (postId: string, versionId: string) => {
    const post = await requirePost(postId);
    if (!post.versions.some((v) => v.id === versionId)) {
      throw new StoreError('not_found', `version ${versionId} is not a version of post ${postId}`);
    }
  };
  const approvalOf = (post: PostDetail, versionId: string, decision: 'approved' | 'rejected') => {
    const approval = post.versions
      .find((v) => v.id === versionId)
      ?.approvals.filter((a) => a.decision === decision)
      .at(-1);
    if (!approval) throw new StoreError('conflict', `no ${decision} decision recorded`);
    return approval;
  };

  /** The brand's posts between `from` and `to` (at most 62 days), optionally for one platform. */
  app.get('/calendar', async (request): Promise<CalendarResponse> => {
    const query = calendarQuerySchema.parse(request.query ?? {});
    if (query.brandId && query.brandId !== deps.brandId) {
      throw new StoreError('not_found', `brand ${query.brandId} is not loaded`);
    }
    const entries = await deps.list({
      brandId: deps.brandId,
      from: query.from,
      to: query.to,
      platform: query.platform,
      timeZone: deps.timeZone,
    });
    return { from: query.from, to: query.to, timezone: deps.timeZone, entries };
  });

  /**
   * Approves a version. 409 `blocked` with the blocking checks when any stands; the figures and
   * quotes listed in `acknowledgements` are recorded as checked by `approvedBy` first (and
   * rolled back with a refused approval). 409 `conflict` for an older version.
   */
  app.post('/posts/:id/approve', async (request): Promise<ApprovalResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    const body = approveBodySchema.parse(request.body ?? {});
    await requireVersionOf(id, body.versionId);
    await deps.approve({
      postVersionId: body.versionId,
      approver: body.approvedBy,
      acknowledgements: body.acknowledgements,
      note: body.note,
    });
    const post = await requirePost(id);
    return { approval: approvalOf(post, body.versionId, 'approved'), post };
  });

  app.post('/posts/:id/reject', async (request): Promise<ApprovalResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    const body = rejectBodySchema.parse(request.body ?? {});
    await requireVersionOf(id, body.versionId);
    await deps.reject({ postVersionId: body.versionId, approver: body.by, note: body.note });
    const post = await requirePost(id);
    return { approval: approvalOf(post, body.versionId, 'rejected'), post };
  });

  /** Schedules or moves an approved post. 409 `not_approved` unless its latest version is approved. */
  app.post('/posts/:id/schedule', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const body = scheduleBodySchema.parse(request.body ?? {});
    await requirePost(id);
    return { post: await deps.schedule(id, body.at) };
  });

  app.post('/posts/:id/unschedule', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    unscheduleBodySchema.parse(request.body ?? {});
    await requirePost(id);
    return { post: await deps.unschedule(id) };
  });

  /**
   * A person's edit as a new version (checks rerun, render queued, approval reset). 409 when
   * `baseVersionId` is not the latest version.
   */
  app.patch('/posts/:id/content', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const body = editContentBodySchema.parse(request.body ?? {});
    await requireVersionOf(id, body.baseVersionId);
    return {
      post: await deps.edit({
        postId: id,
        baseVersionId: body.baseVersionId,
        content: body.content,
        by: body.by,
      }),
    };
  });

  /**
   * Asks the `draft` model for a proposal. 201 with it; 200 with `refused` (budget) or `failed`
   * and its reason, nothing stored. The post does not change.
   */
  app.post('/posts/:id/proposals', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const body = proposalRequestBodySchema.parse(request.body ?? {});
    await requirePost(id);
    const result = await deps.propose({ postId: id, instruction: body.instruction, by: body.by });
    return reply.code(result.status === 'proposed' ? 201 : 200).send(result);
  });

  app.get('/posts/:id/proposals', async (request): Promise<ProposalListResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    return { proposals: await deps.listProposals(id) };
  });

  /** Accepts a proposal: a new version. 409 when it is stale or already decided. */
  app.post('/proposals/:id/accept', async (request): Promise<ProposalAcceptResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    const body = proposalDecisionBodySchema.parse(request.body ?? {});
    return deps.accept({ proposalId: id, by: body.by });
  });

  app.post('/proposals/:id/discard', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const body = proposalDecisionBodySchema.parse(request.body ?? {});
    return { proposal: await deps.discard({ proposalId: id, by: body.by }) };
  });
}
