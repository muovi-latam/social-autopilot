import type {
  BrandInfo,
  BudgetStatus,
  DraftRun,
  DraftsResponse,
  RedraftBody,
  RedraftResponse,
  PlanRun,
  PostSummary,
  Topic,
  TopicDecisionBody,
  TopicsResponse,
  UpdateTopicInput,
} from '@social-autopilot/core';
import {
  brandInfoSchema,
  budgetStatusSchema,
  draftRunResponseSchema,
  draftsResponseSchema,
  redraftResponseSchema,
  planRunSchema,
  postListResponseSchema,
  topicSchema,
  topicsResponseSchema,
} from '@social-autopilot/core';

/** An API error with the server's message (`{ error }`) and HTTP status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...init.headers } : init.headers,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `${init.method ?? 'GET'} ${path} failed with ${response.status}`;
    throw new ApiError(response.status, message);
  }
  return body;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

export async function fetchPosts(signal?: AbortSignal): Promise<PostSummary[]> {
  return postListResponseSchema.parse(await request('/posts', { signal })).posts;
}

export async function fetchBrand(signal?: AbortSignal): Promise<BrandInfo> {
  return brandInfoSchema.parse(await request('/brand', { signal }));
}

export async function fetchBudget(signal?: AbortSignal): Promise<BudgetStatus> {
  return budgetStatusSchema.parse(await request('/budget', { signal }));
}

export async function fetchTopics(
  weekStart: string,
  signal?: AbortSignal,
): Promise<TopicsResponse> {
  const query = new URLSearchParams({ weekStart });
  return topicsResponseSchema.parse(await request(`/topics?${query}`, { signal }));
}

export async function runPlan(weekStart: string, force: boolean): Promise<PlanRun> {
  const body = (await request('/plan/run', json('POST', { weekStart, force }))) as { run: unknown };
  return planRunSchema.parse(body.run);
}

export async function decideTopic(topicId: string, body: TopicDecisionBody): Promise<Topic> {
  return topicSchema.parse(await request(`/topics/${topicId}/decision`, json('POST', body)));
}

export async function updateTopic(topicId: string, patch: UpdateTopicInput): Promise<Topic> {
  return topicSchema.parse(await request(`/topics/${topicId}`, json('PATCH', patch)));
}

export async function fetchDrafts(
  weekStart: string,
  signal?: AbortSignal,
): Promise<DraftsResponse> {
  const query = new URLSearchParams({ weekStart });
  return draftsResponseSchema.parse(await request(`/posts?${query}`, { signal }));
}

export async function draftTopic(topicId: string): Promise<DraftRun> {
  return draftRunResponseSchema.parse(await request(`/topics/${topicId}/draft`, { method: 'POST' }))
    .run;
}

export async function redraftPost(postId: string, body: RedraftBody): Promise<RedraftResponse> {
  return redraftResponseSchema.parse(await request(`/posts/${postId}/redraft`, json('POST', body)));
}
