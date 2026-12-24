import { xPostCost } from '@social-autopilot/core';
import { GraphError } from '../meta/graph.js';
import type { AppHttp } from './http.js';
import { httpError } from './http.js';
import type { AppPublishInput, AppPublishOutcome, XProgress } from './publish.js';
import { fail } from './publish.js';

/**
 * A post or a thread on X through the company's own X app (issue #46, part C). Checked on
 * 2026-12-23:
 *
 * - `POST https://api.x.com/2/tweets` with `text` ("At most 280 characters unless the account
 *   has X Premium"), `media.media_ids`, `reply.in_reply_to_tweet_id`; answers `data.id`
 *   (https://docs.x.com/x-api/posts/create-post). A thread is each part posted as a reply to
 *   the part before it.
 * - One image in one request: `POST /2/media/upload` with `media` and `media_category`
 *   (`tweet_image`), answers `data.id` (https://docs.x.com/x-api/media/upload-media). A video:
 *   `POST /2/media/upload/initialize` (`media_type`, `total_bytes`, `media_category:
 *   tweet_video`) → `data.id`; `POST /2/media/upload/{id}/append` (multipart `media`,
 *   `segment_index`), segments "up to 8 MB"; `POST /2/media/upload/{id}/finalize`; then
 *   `GET /2/media/upload?command=STATUS&media_id=…` while `processing_info.state` is `pending`
 *   or `in_progress` (https://docs.x.com/x-api/media/quickstart/media-upload-chunked). The
 *   scope is `media` (https://docs.x.com/x-api/media/initialize-media-upload).
 * - Pay per use: "Post: Create | $0.015 per request", "Post: Create (with URL) | $0.200 per
 *   request" (https://docs.x.com/x-api/getting-started/pricing). Every part of a thread is a
 *   post; the cost is logged before posting.
 * - Reading posts back is paid ("Posts: Read | $0.005 per resource"): a resumed attempt that
 *   finds a part started without its id stops with a note instead of looking or posting twice.
 */

const API = 'https://api.x.com/2';
export const X_SEGMENT_BYTES = 4 * 1024 * 1024;
export const X_STATUS_TRIES = 30;

/** The parts to post: the thread when there is one, else the text. */
export function xParts(input: Pick<AppPublishInput, 'text' | 'thread'>): string[] {
  const thread = (input.thread ?? []).map((p) => p.trim()).filter(Boolean);
  if (thread.length > 0) return thread;
  const split = input.text
    .split(/^\s*---\s*$/m)
    .map((p) => p.trim())
    .filter(Boolean);
  return split.length > 0 ? split : [input.text.trim()];
}

export async function publishToX(
  http: AppHttp,
  input: AppPublishInput,
): Promise<AppPublishOutcome> {
  const parts = xParts(input);
  const progress: XProgress = { ...(input.progress.x ?? {}) };
  const save = async () => {
    input.progress = { ...input.progress, x: { ...progress } };
    await input.saveProgress(input.progress);
  };
  const postIds = [...(progress.postIds ?? [])];
  const startedAt = [...(progress.startedAt ?? [])];
  const handle = input.profile.handle;
  const link = (id: string) =>
    handle ? `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(id)}` : null;

  const videos = input.files.filter((f) => f.kind === 'video');
  if (videos.length > 1 || (videos.length === 1 && input.files.length > 1)) {
    throw fail('an X post takes one video, or images: not both');
  }

  const cost = xPostCost(parts);
  if (!postIds[0]) {
    input.log(
      `x: posting ${parts.length} part(s); at X's listed prices this costs about $${cost.usd.toFixed(3)}`,
    );
  }

  // The media go on the first part.
  const mediaIds = [...(progress.mediaIds ?? [])];
  if (!postIds[0]) {
    for (const [i, file] of input.files.entries()) {
      if (mediaIds[i]) continue;
      const opened = await input.readFile(file.fileId);
      mediaIds[i] =
        file.kind === 'video'
          ? await uploadVideo(http, input, opened)
          : await uploadImage(http, input, opened);
      progress.mediaIds = mediaIds;
      await save();
    }
  }

  for (const [i, text] of parts.entries()) {
    if (postIds[i]) continue;
    if (startedAt[i]) {
      throw fail(
        `part ${i + 1} of the X post may have been created at ${startedAt[i]} without its id coming back; ` +
          'check the account before retrying (reading posts back is paid, so this tool does not look)',
      );
    }
    const previous = i > 0 ? postIds[i - 1] : null;
    const body = {
      text,
      ...(i === 0 && mediaIds.length > 0
        ? { media: { media_ids: mediaIds.filter((m): m is string => typeof m === 'string') } }
        : {}),
      ...(previous ? { reply: { in_reply_to_tweet_id: previous } } : {}),
    };
    startedAt[i] = input.now().toISOString();
    progress.startedAt = startedAt;
    await save();
    let created;
    try {
      created = await http.request<{ data?: { id?: string } }>({
        method: 'POST',
        url: `${API}/tweets`,
        json: body,
        bearer: input.token,
        what: `X post (part ${i + 1} of ${parts.length})`,
      });
    } catch (error) {
      if (
        error instanceof GraphError &&
        !error.details.ambiguous &&
        error.details.status !== null
      ) {
        startedAt[i] = null;
        progress.startedAt = startedAt;
        await save();
      }
      throw error;
    }
    const id = created.body?.data?.id;
    if (!id) throw fail(`X created part ${i + 1} but returned no id; check the account`);
    postIds[i] = id;
    progress.postIds = postIds;
    await save();
  }
  const first = postIds[0];
  if (!first) throw fail('X returned no id for the first post');
  input.log(`x: posted ${parts.length} part(s), first ${first}`);
  return {
    externalId: first,
    permalink: link(first),
    note: parts.length > 1 ? `thread of ${parts.length} posts: ${postIds.join(', ')}` : null,
  };
}

async function uploadImage(
  http: AppHttp,
  input: AppPublishInput,
  file: { bytes: Buffer; mime: string },
): Promise<string> {
  const form = new FormData();
  form.set('media', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), 'image');
  form.set('media_category', 'tweet_image');
  const response = await http.request<{ data?: { id?: string } }>({
    method: 'POST',
    url: `${API}/media/upload`,
    body: form,
    bearer: input.token,
    timeoutMs: 10 * 60_000,
    what: 'X image upload',
  });
  const id = response.body?.data?.id;
  if (!id) throw fail('X returned no media id for the image');
  return id;
}

async function uploadVideo(
  http: AppHttp,
  input: AppPublishInput,
  file: { bytes: Buffer; mime: string },
): Promise<string> {
  const init = await http.request<{ data?: { id?: string } }>({
    method: 'POST',
    url: `${API}/media/upload/initialize`,
    json: { media_type: file.mime, total_bytes: file.bytes.length, media_category: 'tweet_video' },
    bearer: input.token,
    what: 'X video upload start',
  });
  const id = init.body?.data?.id;
  if (!id) throw fail('X returned no upload id for the video');
  for (let index = 0, at = 0; at < file.bytes.length; index++, at += X_SEGMENT_BYTES) {
    const form = new FormData();
    form.set(
      'media',
      new Blob([new Uint8Array(file.bytes.subarray(at, at + X_SEGMENT_BYTES))], {
        type: 'application/octet-stream',
      }),
      'segment',
    );
    form.set('segment_index', String(index));
    await http.request({
      method: 'POST',
      url: `${API}/media/upload/${encodeURIComponent(id)}/append`,
      body: form,
      bearer: input.token,
      timeoutMs: 10 * 60_000,
      what: `X video segment ${index}`,
    });
  }
  type Processing = { state?: string; check_after_secs?: number };
  const finalized = await http.request<{ data?: { processing_info?: Processing } }>({
    method: 'POST',
    url: `${API}/media/upload/${encodeURIComponent(id)}/finalize`,
    bearer: input.token,
    what: 'X video upload finish',
  });
  let processing = finalized.body?.data?.processing_info;
  for (let i = 0; processing && i < X_STATUS_TRIES; i++) {
    if (processing.state === 'succeeded') return id;
    if (processing.state === 'failed') throw fail('X could not process the video');
    await input.sleep(Math.max(1, processing.check_after_secs ?? 5) * 1000);
    const status = await http.request<{ data?: { processing_info?: Processing } }>({
      method: 'GET',
      url: `${API}/media/upload?command=STATUS&media_id=${encodeURIComponent(id)}`,
      bearer: input.token,
      what: 'X video status',
    });
    processing = status.body?.data?.processing_info;
  }
  if (processing && processing.state !== 'succeeded') {
    throw httpError('X is still processing the video; the post is tried again later', 'transient');
  }
  return id;
}
