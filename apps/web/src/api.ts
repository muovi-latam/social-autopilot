import type {
  MediaItem,
  MediaListQuery,
  MediaListResponse,
  PostDetail,
  RenderSet,
  SwapSlotBody,
  UpdateMediaInput,
  UpdateMediaResponse,
  UploadMediaResponse,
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
  mediaItemSchema,
  mediaListResponseSchema,
  postDetailSchema,
  renderResponseSchema,
  updateMediaResponseSchema,
  uploadMediaResponseSchema,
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
  // A FormData body sets its own multipart content type, with the boundary.
  const isJson = init.body !== undefined && !(init.body instanceof FormData);
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: isJson ? { 'content-type': 'application/json', ...init.headers } : init.headers,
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

// --- Media library -----------------------------------------------------------------

export const mediaFileUrl = (id: string) => `/api/media/${id}/file`;
export const mediaThumbUrl = (id: string) => `/api/media/${id}/thumb`;

export async function fetchMedia(
  query: MediaListQuery = {},
  signal?: AbortSignal,
): Promise<MediaListResponse> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return mediaListResponseSchema.parse(await request(`/media?${params}`, { signal }));
}

export interface UploadFields {
  uploadedBy: string;
  tags?: string;
  alt?: string;
  description?: string;
  source?: 'own' | 'stock_licensed';
  peopleVisible?: boolean;
  consentRecordedBy?: string;
  consentScope?: string;
}

export async function uploadMedia(file: File, fields: UploadFields): Promise<UploadMediaResponse> {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== '') body.append(key, String(value));
  }
  body.append('file', file); // after the fields
  return uploadMediaResponseSchema.parse(await request('/media', { method: 'POST', body }));
}

export async function updateMedia(
  id: string,
  patch: UpdateMediaInput,
): Promise<UpdateMediaResponse> {
  return updateMediaResponseSchema.parse(await request(`/media/${id}`, json('PATCH', patch)));
}

export async function deleteMedia(id: string): Promise<MediaItem> {
  const body = (await request(`/media/${id}`, { method: 'DELETE' })) as { item: unknown };
  return mediaItemSchema.parse(body.item);
}

export async function swapSlotMedia(postId: string, body: SwapSlotBody): Promise<PostDetail> {
  const response = (await request(`/posts/${postId}/media`, json('POST', body))) as {
    post: unknown;
  };
  return postDetailSchema.parse(response.post);
}

// --- Renders -----------------------------------------------------------------------

export const renderFileUrl = (id: string) => `/api/renders/${id}/file`;

/** Queues a render of the post's latest version; the worker draws it on its next sweep. */
export async function requestRender(postId: string, requestedBy: string): Promise<RenderSet> {
  return renderResponseSchema.parse(
    await request(`/posts/${postId}/render`, json('POST', { requestedBy })),
  ).render;
}
