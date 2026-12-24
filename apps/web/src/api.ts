import type {
  BrandChangeResponse,
  BrandKitsResponse,
  CreateBrandKitBody,
  RedeemApprovalLinkResponse,
  SetupStatus,
  MarkPostedBody,
  MarkScheduledBody,
  ScheduledElsewhereResponse,
  UndoScheduledBody,
  NotPostedBody,
  NotPostedResponse,
  PostingHistoryResponse,
  PostingKit,
  PublicationResponse,
  ToPostResponse,
  UndoPostedBody,
  ApprovalResponse,
  ApproveBody,
  ConnectionsResponse,
  CatalogSong,
  ConnectionTestResponse,
  SaveMetaAppResponse,
  SaveOwnAppResponse,
  OwnAppProvider,
  VersionSong,
  OauthSessionResponse,
  Publication,
  PublishMode,
  CalendarResponse,
  EditContentBody,
  Platform,
  Proposal,
  ProposalAcceptResponse,
  ProposalRequestBody,
  ProposalResponse,
  RejectBody,
  VersionCheck,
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
  brandChangeResponseSchema,
  brandKitsResponseSchema,
  redeemApprovalLinkResponseSchema,
  setupStatusSchema,
  notPostedResponseSchema,
  scheduledElsewhereResponseSchema,
  postingHistoryResponseSchema,
  postingKitSchema,
  publicationResponseSchema,
  toPostResponseSchema,
  approvalResponseSchema,
  blockedResponseSchema,
  connectionsResponseSchema,
  catalogSongSearchResponseSchema,
  connectionTestResponseSchema,
  saveMetaAppResponseSchema,
  saveOwnAppResponseSchema,
  versionSongResponseSchema,
  oauthSessionResponseSchema,
  oauthStartResponseSchema,
  publicationListResponseSchema,
  calendarResponseSchema,
  proposalAcceptResponseSchema,
  proposalListResponseSchema,
  proposalResponseSchema,
  proposalSchema,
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
    /** The parsed error body, for errors that carry more than a message. */
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Sent with every request; the server refuses changes without it (requestGuard.ts). */
const CLIENT_HEADER = 'x-social-autopilot-client';

async function request(path: string, init: RequestInit = {}): Promise<unknown> {
  // A FormData body sets its own multipart content type, with the boundary.
  const isJson = init.body !== undefined && !(init.body instanceof FormData);
  // The server refuses changes without this header: a page on another website cannot add it.
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      [CLIENT_HEADER]: 'web',
      ...(isJson ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `${init.method ?? 'GET'} ${path} failed with ${response.status}`;
    throw new ApiError(response.status, message, body);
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

// --- Calendar, approvals and edits (issue #11) ---------------------------------------

/** A refused approval (409 `blocked`): the checks that stand in the way. */
export class BlockedError extends ApiError {
  constructor(
    message: string,
    readonly blocking: VersionCheck[],
  ) {
    super(409, message);
    this.name = 'BlockedError';
  }
}

export async function fetchCalendar(
  query: { from: string; to: string; platform?: Platform | undefined },
  signal?: AbortSignal,
): Promise<CalendarResponse> {
  const params = new URLSearchParams({ from: query.from, to: query.to });
  if (query.platform) params.set('platform', query.platform);
  return calendarResponseSchema.parse(await request(`/calendar?${params}`, { signal }));
}

export async function fetchPost(postId: string, signal?: AbortSignal): Promise<PostDetail> {
  return postDetailSchema.parse(await request(`/posts/${postId}`, { signal }));
}

export async function approvePost(postId: string, body: ApproveBody): Promise<ApprovalResponse> {
  try {
    return approvalResponseSchema.parse(
      await request(`/posts/${postId}/approve`, json('POST', body)),
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.body) {
      const blocked = blockedResponseSchema.safeParse(error.body);
      if (blocked.success) throw new BlockedError(blocked.data.error, blocked.data.blocking);
    }
    throw error;
  }
}

export async function rejectPost(postId: string, body: RejectBody): Promise<ApprovalResponse> {
  return approvalResponseSchema.parse(await request(`/posts/${postId}/reject`, json('POST', body)));
}

const postOf = (body: unknown) => postDetailSchema.parse((body as { post: unknown }).post);

export async function schedulePost(postId: string, at: string): Promise<PostDetail> {
  return postOf(await request(`/posts/${postId}/schedule`, json('POST', { at })));
}

export async function unschedulePost(postId: string): Promise<PostDetail> {
  return postOf(await request(`/posts/${postId}/unschedule`, json('POST', {})));
}

export async function editPostContent(postId: string, body: EditContentBody): Promise<PostDetail> {
  return postOf(await request(`/posts/${postId}/content`, json('PATCH', body)));
}

export async function requestProposal(
  postId: string,
  body: ProposalRequestBody,
): Promise<ProposalResponse> {
  return proposalResponseSchema.parse(
    await request(`/posts/${postId}/proposals`, json('POST', body)),
  );
}

export async function fetchProposals(postId: string, signal?: AbortSignal): Promise<Proposal[]> {
  return proposalListResponseSchema.parse(await request(`/posts/${postId}/proposals`, { signal }))
    .proposals;
}

export async function acceptProposal(
  proposalId: string,
  by: string,
): Promise<ProposalAcceptResponse> {
  return proposalAcceptResponseSchema.parse(
    await request(`/proposals/${proposalId}/accept`, json('POST', { by })),
  );
}

export async function discardProposal(proposalId: string, by: string): Promise<Proposal> {
  const body = (await request(`/proposals/${proposalId}/discard`, json('POST', { by }))) as {
    proposal: unknown;
  };
  return proposalSchema.parse(body.proposal);
}

// --- Connections and publishing (issues #23 and #12) ---------------------------------------
// No call here ever receives a token: the server keeps them encrypted and never returns them.

export async function fetchConnections(signal?: AbortSignal): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(await request('/connections', { signal }));
}

export async function setConnectionMode(
  platform: Platform,
  mode: PublishMode,
  by: string,
): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request(`/connections/${platform}/mode`, json('PUT', { mode, by })),
  );
}

/** Pauses one platform, or the whole brand when `platform` is null. */
export async function setPublishingPause(
  platform: Platform | null,
  paused: boolean,
  by: string,
): Promise<ConnectionsResponse> {
  const path = platform ? `/connections/${platform}/pause` : '/connections/pause';
  return connectionsResponseSchema.parse(await request(path, json('PUT', { paused, by })));
}

/** Starts Facebook Login; the browser then goes to the returned URL. */
export async function startMetaLogin(by: string): Promise<string> {
  return oauthStartResponseSchema.parse(
    await request('/connections/meta/oauth/start', json('POST', { by })),
  ).url;
}

export async function fetchMetaSession(
  id: string,
  signal?: AbortSignal,
): Promise<OauthSessionResponse> {
  return oauthSessionResponseSchema.parse(
    await request(`/connections/meta/sessions/${id}`, { signal }),
  );
}

export async function selectMetaPage(
  sessionId: string,
  pageId: string,
  by: string,
): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request(`/connections/meta/sessions/${sessionId}/select`, json('POST', { pageId, by })),
  );
}

export async function pasteMetaToken(token: string, by: string): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request('/connections/meta/token', json('POST', { token, by })),
  );
}

export async function checkMetaToken(): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request('/connections/meta/check', json('POST', {})),
  );
}

export async function disconnectMeta(by: string): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request('/connections/meta', json('DELETE', { by })),
  );
}

// --- The company's own Meta app (issue #46, part B) ------------------------------------------
// The App secret goes to this computer's server once and is never sent back.

export async function saveMetaApp(
  appId: string,
  appSecret: string,
  by: string,
): Promise<SaveMetaAppResponse> {
  return saveMetaAppResponseSchema.parse(
    await request('/connections/meta/app', json('PUT', { appId, appSecret, by })),
  );
}

export async function forgetMetaApp(by: string): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request('/connections/meta/app', json('DELETE', { by })),
  );
}

export async function testMetaConnection(): Promise<ConnectionTestResponse> {
  return connectionTestResponseSchema.parse(
    await request('/connections/meta/test', json('POST', {})),
  );
}

export async function searchCatalogSongs(
  query: string,
  signal?: AbortSignal,
): Promise<CatalogSong[]> {
  return catalogSongSearchResponseSchema.parse(
    await request(`/connections/meta/songs?${new URLSearchParams({ q: query })}`, { signal }),
  ).songs;
}

export async function fetchVersionSong(
  postId: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<VersionSong | null> {
  return versionSongResponseSchema.parse(
    await request(`/posts/${postId}/versions/${versionId}/song`, { signal }),
  ).song;
}

export async function setVersionSong(
  postId: string,
  versionId: string,
  audioId: string,
  by: string,
): Promise<VersionSong | null> {
  return versionSongResponseSchema.parse(
    await request(`/posts/${postId}/versions/${versionId}/song`, json('PUT', { audioId, by })),
  ).song;
}

export async function removeVersionSong(
  postId: string,
  versionId: string,
  by: string,
): Promise<void> {
  await request(`/posts/${postId}/versions/${versionId}/song`, json('DELETE', { by }));
}

export async function retryPublish(postId: string, by: string): Promise<Publication[]> {
  return publicationListResponseSchema.parse(
    await request(`/posts/${postId}/publish/retry`, json('POST', { by })),
  ).publications;
}

// --- Posting by hand (issue #13) ----------------------------------------------------------

export async function fetchToPost(days = 14, signal?: AbortSignal): Promise<ToPostResponse> {
  const query = new URLSearchParams({ days: String(days) });
  return toPostResponseSchema.parse(await request(`/to-post?${query}`, { signal }));
}

export async function fetchKit(postId: string, signal?: AbortSignal): Promise<PostingKit> {
  return postingKitSchema.parse(await request(`/posts/${postId}/kit`, { signal }));
}

export const kitFileUrl = (postId: string, fileId: string) =>
  `/api/posts/${postId}/kit/files/${fileId}`;
export const kitArchiveUrl = (postId: string) => `/api/posts/${postId}/kit/archive`;

export async function fetchPostingHistory(
  postId: string,
  signal?: AbortSignal,
): Promise<PostingHistoryResponse> {
  return postingHistoryResponseSchema.parse(
    await request(`/posts/${postId}/posting-history`, { signal }),
  );
}

export async function markPosted(
  postId: string,
  body: MarkPostedBody,
): Promise<PublicationResponse> {
  return publicationResponseSchema.parse(
    await request(`/posts/${postId}/posted`, json('POST', body)),
  );
}

export async function undoPosted(
  postId: string,
  body: UndoPostedBody,
): Promise<PublicationResponse> {
  return publicationResponseSchema.parse(
    await request(`/posts/${postId}/posted/undo`, json('POST', body)),
  );
}

export async function markNotPosted(
  postId: string,
  body: NotPostedBody,
): Promise<NotPostedResponse> {
  return notPostedResponseSchema.parse(
    await request(`/posts/${postId}/not-posted`, json('POST', body)),
  );
}

// --- Scheduled in the platform's own tool, and the week's zip (issue #46) -------------------

/** Every file to post by hand in the brand's week, one zip (the Monday, YYYY-MM-DD). */
export const weekArchiveUrl = (weekStart: string) =>
  `/api/to-post/week-archive?${new URLSearchParams({ weekStart })}`;

export async function markScheduled(
  postId: string,
  body: MarkScheduledBody,
): Promise<ScheduledElsewhereResponse> {
  return scheduledElsewhereResponseSchema.parse(
    await request(`/posts/${postId}/scheduled`, json('POST', body)),
  );
}

export async function undoScheduled(
  postId: string,
  body: UndoScheduledBody,
): Promise<ScheduledElsewhereResponse> {
  return scheduledElsewhereResponseSchema.parse(
    await request(`/posts/${postId}/scheduled/undo`, json('POST', body)),
  );
}

// --- Setup and approval links (issue #45) -----------------------------------------------------

export async function fetchSetup(signal?: AbortSignal): Promise<SetupStatus> {
  return setupStatusSchema.parse(await request('/setup', signal ? { signal } : {}));
}

export async function redeemApprovalLink(token: string): Promise<RedeemApprovalLinkResponse> {
  return redeemApprovalLinkResponseSchema.parse(
    await request('/approval-links/redeem', json('POST', { token })),
  );
}

// --- Brand kits of the data folder (issue #45) ------------------------------------------------

export async function fetchBrandKits(signal?: AbortSignal): Promise<BrandKitsResponse> {
  return brandKitsResponseSchema.parse(await request('/brands', signal ? { signal } : {}));
}

/** "Start your brand": a blank kit in the data folder, made the active brand. */
export async function createBrandKit(body: CreateBrandKitBody): Promise<BrandChangeResponse> {
  return brandChangeResponseSchema.parse(await request('/brands', json('POST', body)));
}

/** The header's brand switch. */
export async function activateBrand(slug: string): Promise<BrandChangeResponse> {
  return brandChangeResponseSchema.parse(await request('/brands/active', json('POST', { slug })));
}

/**
 * After a brand change the local app starts again on the new brand: wait until it answers with
 * it (or give up after `timeoutMs`), so the page can be reloaded on it.
 */
export async function waitForBrand(slug: string, timeoutMs = 30_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, 500));
    try {
      if ((await fetchBrand()).slug === slug) return true;
    } catch {
      // Starting again: not answering for a moment.
    }
  }
  return false;
}

// --- The company's own YouTube, LinkedIn and X apps (issue #46, part C) -------------------

export async function saveOwnApp(
  provider: OwnAppProvider,
  clientId: string,
  clientSecret: string | null,
  by: string,
): Promise<SaveOwnAppResponse> {
  return saveOwnAppResponseSchema.parse(
    await request(
      `/connections/apps/${provider}/app`,
      json('PUT', { clientId, ...(clientSecret ? { clientSecret } : {}), by }),
    ),
  );
}

export async function forgetOwnApp(
  provider: OwnAppProvider,
  by: string,
): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request(`/connections/apps/${provider}/app`, json('DELETE', { by })),
  );
}

export async function startOwnAppLogin(provider: OwnAppProvider, by: string): Promise<string> {
  return oauthStartResponseSchema.parse(
    await request(`/connections/apps/${provider}/oauth/start`, json('POST', { by })),
  ).url;
}

export async function testOwnApp(provider: OwnAppProvider): Promise<ConnectionTestResponse> {
  return connectionTestResponseSchema.parse(
    await request(`/connections/apps/${provider}/test`, json('POST', {})),
  );
}

export async function checkOwnApp(provider: OwnAppProvider): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request(`/connections/apps/${provider}/check`, json('POST', {})),
  );
}

export async function disconnectOwnApp(
  provider: OwnAppProvider,
  by: string,
): Promise<ConnectionsResponse> {
  return connectionsResponseSchema.parse(
    await request(`/connections/apps/${provider}`, json('DELETE', { by })),
  );
}
