import type { ConnectedAccount, PostFormat } from '@social-autopilot/core';
import type { SignedMediaExt } from '../signedMedia.js';
import type { GraphClient } from './graph.js';
import { GRAPH_VIDEO_HOST, GraphError } from './graph.js';
import { audioConfiguration } from './audio.js';

/**
 * Publishing one post version to Instagram or a Facebook Page through the Graph API (issue #12).
 * Never edits or deletes anything on the platform.
 *
 * Checked on 2026-12-23 against Meta's documentation (API version pinned by META_GRAPH_VERSION,
 * default v27.0):
 * - Instagram (https://developers.facebook.com/docs/instagram-platform/content-publishing and
 *   https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media):
 *   create a container with `POST /<IG_ID>/media` (`image_url` + `caption` + `alt_text` for an
 *   image, JPEG only; `media_type=REELS` + `video_url` + `share_to_feed` for a Reel; children
 *   with `is_carousel_item=true` — `media_type=VIDEO` + `video_url` for a video child — then
 *   `media_type=CAROUSEL` + `children` (up to 20, as in skills/_lib/platforms.json) +
 *   `caption`), check `GET /<container>?fields=status_code` (EXPIRED, ERROR, FINISHED,
 *   IN_PROGRESS, PUBLISHED; "once per minute, for no more than 5 minutes"), publish with
 *   `POST /<IG_ID>/media_publish` + `creation_id`. A container not published within 24 hours
 *   expires. `GET /<media>?fields=permalink`
 *   (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-media).
 *   Instagram limits accounts to 100 API-published posts in 24 hours (the same page also says
 *   50 for carousels); an over-limit refusal comes back as an error and is reported.
 * - Facebook Page (https://developers.facebook.com/docs/pages-api/posts): text with
 *   `POST /<page>/feed` + `message`; one photo with `POST /<page>/photos` + `url` + `caption`
 *   (returns `id` and `post_id`); several photos uploaded with `published=false`, then
 *   `POST /<page>/feed` with `attached_media[n]={"media_fbid":"<photo id>"}` (unpublished photos
 *   are deleted after about 24 hours)
 *   (https://developers.facebook.com/docs/graph-api/reference/page/photos); a video with
 *   `POST /<page>/videos` + `file_url` + `title` + `description` on graph-video.facebook.com
 *   (https://developers.facebook.com/docs/graph-api/reference/page/videos,
 *   https://developers.facebook.com/docs/video-api/guides/publishing). Feed posts have
 *   `permalink_url` (https://developers.facebook.com/docs/graph-api/reference/page/feed); the
 *   Video node documents none, so a video's permalink is left empty. Facebook videos go out as
 *   Page videos, not Reels (the Reels API needs the resumable upload flow).
 *
 * Idempotency: every id the platform gives back (child containers, the container, unpublished
 * photos, the media or post id) is saved in `progress` as soon as it exists, and the moment a
 * create call that makes something public starts is saved before the call. An attempt resumed
 * after a crash reuses saved containers (checking their status first), finds a container already
 * PUBLISHED instead of publishing it again, and looks for a Page post or video made since that
 * moment with the same text before creating another.
 */

export interface MediaFile {
  fileId: string;
  kind: 'image' | 'video';
}

export interface InstagramProgress {
  children?: (string | null)[];
  containerId?: string;
  mediaId?: string;
  publishStartedAt?: string;
}

export interface FacebookProgress {
  photoIds?: (string | null)[];
  createStartedAt?: string;
  postId?: string;
  videoId?: string;
}

export interface PublishProgress {
  instagram?: InstagramProgress;
  facebook?: FacebookProgress;
}

export interface PublishInput {
  platform: 'instagram' | 'facebook';
  format: PostFormat;
  caption: string;
  title: string | null;
  altTexts: (string | null)[];
  files: MediaFile[];
  account: ConnectedAccount;
  token: string;
  /**
   * An Instagram catalog song for a Reel (audio.ts): sent as `audio_configuration` on the
   * Reel's container. `token` is then the Facebook user token, as the Audio API asks.
   */
  audio?: { audioId: string } | null;
  mediaUrl(fileId: string, ext: SignedMediaExt): string;
  progress: PublishProgress;
  /** Saves progress before the next step; must not fail silently. */
  saveProgress(progress: PublishProgress): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

export interface PublishOutcome {
  externalId: string | null;
  permalink: string | null;
  /** Something a person should know (the id could not be recovered…). */
  note: string | null;
}

/** "query a container's status once per minute, for no more than 5 minutes". */
export const CONTAINER_POLL_MS = 60_000;
export const CONTAINER_POLL_TRIES = 5;
export const CAROUSEL_MAX_ITEMS = 20;
/** How far back a resumed attempt looks for something it may have created already. */
const RECOVERY_SLACK_MS = 10 * 60_000;

const fail = (message: string, kind: 'permanent' | 'transient' = 'permanent') =>
  new GraphError(message, kind, { status: null, code: null, subcode: null, ambiguous: false });

export async function publishToMeta(
  graph: GraphClient,
  input: PublishInput,
): Promise<PublishOutcome> {
  return input.platform === 'instagram'
    ? publishInstagram(graph, input)
    : publishFacebook(graph, input);
}

// --- Instagram --------------------------------------------------------------------------

interface ContainerStatus {
  status_code?: 'EXPIRED' | 'ERROR' | 'FINISHED' | 'IN_PROGRESS' | 'PUBLISHED';
  status?: string;
}

async function publishInstagram(graph: GraphClient, input: PublishInput): Promise<PublishOutcome> {
  const igUserId = input.account.igUserId;
  if (!igUserId) {
    throw fail('the connected Page has no linked Instagram professional account');
  }
  if (input.files.length === 0) {
    throw fail('Instagram needs an image or a video: this version has no rendered media');
  }
  if (input.files.length > CAROUSEL_MAX_ITEMS) {
    throw fail(
      `Instagram carousels take at most ${CAROUSEL_MAX_ITEMS} items; this one has ${input.files.length}`,
    );
  }
  if (input.audio && (input.files.length !== 1 || input.files[0]?.kind !== 'video')) {
    throw fail('a catalog song goes only on a Reel: one video');
  }
  const state: InstagramProgress = { ...(input.progress.instagram ?? {}) };
  const save = async () => input.saveProgress({ ...input.progress, instagram: { ...state } });

  if (state.mediaId) return instagramDone(graph, input, state.mediaId);

  if (state.containerId) {
    const status = await containerStatus(graph, input.token, state.containerId);
    if (status.status_code === 'PUBLISHED') return recoverInstagram(graph, input, igUserId);
    if (status.status_code === 'EXPIRED') {
      delete state.containerId;
      delete state.children;
      delete state.publishStartedAt;
      await save();
    } else if (status.status_code === 'ERROR') {
      throw fail(
        `Instagram could not process the media (container status: ${status.status ?? 'ERROR'})`,
      );
    }
  }

  if (!state.containerId) {
    if (input.files.length === 1) {
      const [file] = input.files;
      if (!file) throw fail('no media');
      const created =
        file.kind === 'video'
          ? await graph.post<{ id: string }>(
              `${igUserId}/media`,
              {
                media_type: 'REELS',
                video_url: input.mediaUrl(file.fileId, 'mp4'),
                caption: input.caption,
                share_to_feed: true,
                ...(input.audio
                  ? { audio_configuration: audioConfiguration(input.audio.audioId) }
                  : {}),
              },
              input.token,
            )
          : await graph.post<{ id: string }>(
              `${igUserId}/media`,
              {
                image_url: input.mediaUrl(file.fileId, 'jpg'),
                caption: input.caption,
                ...(input.altTexts[0] ? { alt_text: input.altTexts[0].slice(0, 1000) } : {}),
              },
              input.token,
            );
      state.containerId = requireId(created, 'container');
      await save();
    } else {
      const children = [...(state.children ?? [])];
      for (const [index, file] of input.files.entries()) {
        if (children[index]) continue;
        const child = await graph.post<{ id: string }>(
          `${igUserId}/media`,
          file.kind === 'video'
            ? {
                media_type: 'VIDEO',
                video_url: input.mediaUrl(file.fileId, 'mp4'),
                is_carousel_item: true,
              }
            : { image_url: input.mediaUrl(file.fileId, 'jpg'), is_carousel_item: true },
          input.token,
        );
        children[index] = requireId(child, 'carousel item');
        state.children = children;
        await save();
      }
      for (const [index, file] of input.files.entries()) {
        if (file.kind === 'video') await waitFinished(graph, input, children[index] ?? '');
      }
      const created = await graph.post<{ id: string }>(
        `${igUserId}/media`,
        { media_type: 'CAROUSEL', children: children.join(','), caption: input.caption },
        input.token,
      );
      state.containerId = requireId(created, 'carousel container');
      await save();
    }
  }

  const containerId = state.containerId;
  const final = await waitFinished(graph, input, containerId);
  if (final === 'PUBLISHED') return recoverInstagram(graph, input, igUserId);

  state.publishStartedAt = input.now().toISOString();
  await save();
  const published = await graph.post<{ id: string }>(
    `${igUserId}/media_publish`,
    { creation_id: containerId },
    input.token,
  );
  state.mediaId = requireId(published, 'published media');
  await save();
  return instagramDone(graph, input, state.mediaId);
}

async function containerStatus(
  graph: GraphClient,
  token: string,
  id: string,
): Promise<ContainerStatus> {
  return graph.get<ContainerStatus>(id, { fields: 'status_code,status' }, token);
}

/** Polls a container until FINISHED (or PUBLISHED); a still running one is a transient error. */
async function waitFinished(
  graph: GraphClient,
  input: PublishInput,
  id: string,
): Promise<'FINISHED' | 'PUBLISHED'> {
  for (let attempt = 0; attempt < CONTAINER_POLL_TRIES; attempt++) {
    if (attempt > 0) await input.sleep(CONTAINER_POLL_MS);
    const status = await containerStatus(graph, input.token, id);
    switch (status.status_code) {
      case 'FINISHED':
      case 'PUBLISHED':
        return status.status_code;
      case 'ERROR':
        throw fail(
          `Instagram could not process the media (container status: ${status.status ?? 'ERROR'})`,
        );
      case 'EXPIRED':
        throw fail(
          'the Instagram container expired before it was published; it is created again on retry',
          'transient',
        );
      default:
      // IN_PROGRESS (or no status yet): wait and look again.
    }
  }
  throw fail(
    'Instagram is still processing the media; the next attempt checks the same container',
    'transient',
  );
}

async function instagramDone(
  graph: GraphClient,
  input: PublishInput,
  mediaId: string,
): Promise<PublishOutcome> {
  try {
    const media = await graph.get<{ permalink?: string }>(
      mediaId,
      { fields: 'permalink' },
      input.token,
    );
    return { externalId: mediaId, permalink: media.permalink ?? null, note: null };
  } catch {
    return {
      externalId: mediaId,
      permalink: null,
      note: 'published; the permalink could not be read',
    };
  }
}

/**
 * The container says PUBLISHED but the media id was not saved (the worker stopped right after
 * publishing): find the media among the account's latest by its caption and time.
 */
async function recoverInstagram(
  graph: GraphClient,
  input: PublishInput,
  igUserId: string,
): Promise<PublishOutcome> {
  const since =
    Date.parse(input.progress.instagram?.publishStartedAt ?? '') ||
    input.now().getTime() - 86_400_000;
  try {
    const list = await graph.get<{
      data?: { id: string; caption?: string; permalink?: string; timestamp?: string }[];
    }>(`${igUserId}/media`, { fields: 'id,caption,permalink,timestamp', limit: 25 }, input.token);
    const match = (list.data ?? []).find(
      (m) =>
        (m.caption ?? '') === input.caption &&
        Date.parse(m.timestamp ?? '') >= since - RECOVERY_SLACK_MS,
    );
    if (match) return { externalId: match.id, permalink: match.permalink ?? null, note: null };
  } catch {
    // fall through: it is published, only its id is unknown
  }
  return {
    externalId: null,
    permalink: null,
    note: 'Instagram reports the post as published, but its id could not be found again',
  };
}

// --- Facebook Page -------------------------------------------------------------------------

async function publishFacebook(graph: GraphClient, input: PublishInput): Promise<PublishOutcome> {
  const pageId = input.account.pageId;
  const state: FacebookProgress = { ...(input.progress.facebook ?? {}) };
  const save = async () => input.saveProgress({ ...input.progress, facebook: { ...state } });
  const images = input.files.filter((f) => f.kind === 'image');
  const video = input.files.find((f) => f.kind === 'video');
  const isVideo = input.format === 'video' && video !== undefined;

  if (state.postId) return facebookDone(graph, input, state.postId);
  if (state.videoId) return { externalId: state.videoId, permalink: null, note: null };

  // A create call started earlier and its answer was lost: look before creating another.
  if (state.createStartedAt) {
    const found = isVideo
      ? await findVideo(graph, input, pageId, state.createStartedAt)
      : await findPost(graph, input, pageId, state.createStartedAt);
    if (found) {
      if (isVideo) state.videoId = found;
      else state.postId = found;
      await save();
      return isVideo
        ? { externalId: found, permalink: null, note: null }
        : facebookDone(graph, input, found);
    }
  }

  if (isVideo) {
    state.createStartedAt = input.now().toISOString();
    await save();
    const created = await graph.post<{ id: string }>(
      `${pageId}/videos`,
      {
        file_url: input.mediaUrl(video.fileId, 'mp4'),
        description: input.caption,
        ...(input.title ? { title: input.title } : {}),
      },
      input.token,
      { host: GRAPH_VIDEO_HOST },
    );
    state.videoId = requireId(created, 'video');
    await save();
    return { externalId: state.videoId, permalink: null, note: null };
  }

  if (images.length === 0) {
    state.createStartedAt = input.now().toISOString();
    await save();
    const created = await graph.post<{ id: string }>(
      `${pageId}/feed`,
      { message: input.caption },
      input.token,
    );
    state.postId = requireId(created, 'post');
    await save();
    return facebookDone(graph, input, state.postId);
  }

  if (images.length === 1) {
    const [image] = images;
    if (!image) throw fail('no image');
    state.createStartedAt = input.now().toISOString();
    await save();
    const created = await graph.post<{ id: string; post_id?: string }>(
      `${pageId}/photos`,
      { url: input.mediaUrl(image.fileId, 'png'), caption: input.caption },
      input.token,
    );
    state.postId = created.post_id ?? requireId(created, 'photo');
    await save();
    return facebookDone(graph, input, state.postId);
  }

  // Several photos: upload each unpublished (saved as they come), then one feed post.
  const photoIds = [...(state.photoIds ?? [])];
  for (const [index, image] of images.entries()) {
    if (photoIds[index]) continue;
    const photo = await graph.post<{ id: string }>(
      `${pageId}/photos`,
      { url: input.mediaUrl(image.fileId, 'png'), published: false },
      input.token,
    );
    photoIds[index] = requireId(photo, 'photo');
    state.photoIds = photoIds;
    await save();
  }
  const attached: Record<string, string> = {};
  photoIds.forEach((id, index) => {
    attached[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id });
  });
  state.createStartedAt = input.now().toISOString();
  await save();
  const created = await graph.post<{ id: string }>(
    `${pageId}/feed`,
    { message: input.caption, ...attached },
    input.token,
  );
  state.postId = requireId(created, 'post');
  await save();
  return facebookDone(graph, input, state.postId);
}

async function facebookDone(
  graph: GraphClient,
  input: PublishInput,
  postId: string,
): Promise<PublishOutcome> {
  try {
    const post = await graph.get<{ permalink_url?: string }>(
      postId,
      { fields: 'permalink_url' },
      input.token,
    );
    return { externalId: postId, permalink: post.permalink_url ?? null, note: null };
  } catch {
    return {
      externalId: postId,
      permalink: null,
      note: 'published; the permalink could not be read',
    };
  }
}

async function findPost(
  graph: GraphClient,
  input: PublishInput,
  pageId: string,
  startedAt: string,
) {
  const since = Date.parse(startedAt) - RECOVERY_SLACK_MS;
  const list = await graph.get<{
    data?: { id: string; message?: string; created_time?: string }[];
  }>(`${pageId}/feed`, { fields: 'id,message,created_time,permalink_url', limit: 25 }, input.token);
  return (
    (list.data ?? []).find(
      (p) => (p.message ?? '') === input.caption && Date.parse(p.created_time ?? '') >= since,
    )?.id ?? null
  );
}

async function findVideo(
  graph: GraphClient,
  input: PublishInput,
  pageId: string,
  startedAt: string,
) {
  const since = Date.parse(startedAt) - RECOVERY_SLACK_MS;
  const list = await graph.get<{
    data?: { id: string; description?: string; created_time?: string }[];
  }>(`${pageId}/videos`, { fields: 'id,description,created_time', limit: 25 }, input.token);
  return (
    (list.data ?? []).find(
      (v) => (v.description ?? '') === input.caption && Date.parse(v.created_time ?? '') >= since,
    )?.id ?? null
  );
}

function requireId(body: { id?: unknown }, what: string): string {
  if (typeof body.id !== 'string' || body.id.length === 0) {
    throw fail(`the Graph API returned no id for the ${what}`, 'transient');
  }
  return body.id;
}
