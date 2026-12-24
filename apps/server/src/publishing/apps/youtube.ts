import type { AppHttp } from './http.js';
import { httpError } from './http.js';
import type { AppPublishInput, AppPublishOutcome, YouTubeProgress } from './publish.js';
import { fail } from './publish.js';

/**
 * A video to YouTube through the company's own Google app (issue #46, part C), with
 * `videos.insert` and the resumable upload protocol. Checked on 2026-12-23:
 *
 * - Start: `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`
 *   with `X-Upload-Content-Length` and `X-Upload-Content-Type`, the video resource as JSON;
 *   "the API server will respond with a `200` (`OK`) HTTP status code, and the response will
 *   include a `Location` HTTP header". Upload: `PUT` the bytes to that address; "HTTP `201`
 *   (`Created`)", the body "is the `video` resource". An interrupted upload answers
 *   "308 Resume Incomplete" with a `Range` header; a status check is a `PUT` with
 *   `Content-Range` of `bytes`, an asterisk, `/TOTAL`; an expired session answers 404 and must start over
 *   (https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol).
 * - Fields: `snippet.title` "maximum length of 100 characters", `snippet.description` "5,000
 *   characters", both "any valid UTF-8 characters except `<` and `>`"; `snippet.tags` "maximum
 *   total length of 500 characters"; `status.privacyStatus` `public`, `unlisted` or `private`
 *   (default `public`); `status.selfDeclaredMadeForKids`
 *   (https://developers.google.com/youtube/v3/docs/videos).
 * - Quota: "the dedicated Video Uploads quota bucket (`1` unit per call, with default limits of
 *   `100` uploads per day" (https://developers.google.com/youtube/v3/docs/videos/insert). A
 *   quota refusal is retried later with backoff (http.ts).
 * - Since 2026-11-02, "Videos uploaded through the `videos.insert` method from unverified API
 *   projects are no longer restricted to private viewing mode"
 *   (https://developers.google.com/youtube/v3/revision_history): the privacy status asked for
 *   is the one the video gets.
 * - Shorts: the API has no Shorts flag in these pages. YouTube's help says Shorts are vertical
 *   videos "up to 3 minutes long" (https://support.google.com/youtube/answer/10059070): a
 *   vertical render of that length is uploaded the same way as any video, and a longer one is
 *   a regular video.
 */

const UPLOAD =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';

const clean = (text: string, max: number) => {
  const plain = text.replace(/[<>]/g, '').trim();
  return plain.length <= max ? plain : `${plain.slice(0, max - 1).trimEnd()}…`;
};

/** Tags from the hashtags, without `#`, kept while the total stays within 500 characters. */
export function youtubeTags(hashtags: readonly string[]): string[] {
  const tags: string[] = [];
  let total = 0;
  for (const raw of hashtags) {
    const tag = raw.replace(/^#+/, '').replace(/[<>]/g, '').trim();
    if (tag.length < 2 || tag.length > 100 || tags.includes(tag)) continue;
    if (total + tag.length > 500) break;
    tags.push(tag);
    total += tag.length;
  }
  return tags;
}

/** The video resource sent to `videos.insert`. */
export function youtubeVideoResource(input: AppPublishInput) {
  const firstLine = input.text.split('\n').find((l) => l.trim().length > 0) ?? 'Video';
  const title = clean(input.title?.trim() || firstLine, 100);
  if (!title) throw fail('a YouTube video needs a title');
  return {
    snippet: {
      title,
      description: clean(input.text, 5000),
      tags: youtubeTags(input.hashtags),
    },
    status: {
      privacyStatus: input.youtube.privacyStatus,
      ...(input.youtube.madeForKids !== null
        ? { selfDeclaredMadeForKids: input.youtube.madeForKids }
        : {}),
    },
  };
}

export async function publishToYouTube(
  http: AppHttp,
  input: AppPublishInput,
): Promise<AppPublishOutcome> {
  const videos = input.files.filter((f) => f.kind === 'video');
  if (videos.length !== 1 || input.files.length !== 1) {
    throw fail('YouTube takes one video: this version has no single rendered video');
  }
  const progress: YouTubeProgress = { ...(input.progress.youtube ?? {}) };
  const save = async () => {
    input.progress = { ...input.progress, youtube: { ...progress } };
    await input.saveProgress(input.progress);
  };
  const done = (id: string): AppPublishOutcome => ({
    externalId: id,
    permalink: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
    note: null,
  });
  if (progress.videoId) return done(progress.videoId);

  const [video] = videos;
  if (!video) throw fail('YouTube takes one video: this version has no rendered video');
  const file = await input.readFile(video.fileId);
  const total = file.bytes.length;

  // A resumed attempt: ask the session how far it got before sending anything.
  if (progress.uploadUrl) {
    const status = await http.request<{ id?: string }>({
      method: 'PUT',
      url: progress.uploadUrl,
      headers: { 'content-range': `bytes */${total}` },
      bearer: input.token,
      accept: [308, 404],
      what: 'YouTube upload status',
    });
    if (status.status === 200 || status.status === 201) {
      if (!status.body?.id) throw fail('YouTube finished the upload but returned no video id');
      progress.videoId = status.body.id;
      await save();
      return done(status.body.id);
    }
    if (status.status === 308) {
      const range = status.headers.get('range');
      const received = range ? Number(/bytes=0-(\d+)/.exec(range)?.[1] ?? -1) + 1 : 0;
      return finish(http, input, progress, save, done, file, received);
    }
    // 404: the session expired before anything finished; start a new one.
    delete progress.uploadUrl;
  }

  const started = await http.request({
    method: 'POST',
    url: UPLOAD,
    headers: {
      'x-upload-content-length': String(total),
      'x-upload-content-type': file.mime,
    },
    json: youtubeVideoResource(input),
    bearer: input.token,
    what: 'YouTube upload start',
  });
  const location = started.headers.get('location');
  if (!location) throw httpError('YouTube returned no upload address', 'transient');
  progress.uploadUrl = location;
  progress.uploadStartedAt = input.now().toISOString();
  await save();
  return finish(http, input, progress, save, done, file, 0);
}

async function finish(
  http: AppHttp,
  input: AppPublishInput,
  progress: YouTubeProgress,
  save: () => Promise<void>,
  done: (id: string) => AppPublishOutcome,
  file: { bytes: Buffer; mime: string },
  from: number,
): Promise<AppPublishOutcome> {
  const total = file.bytes.length;
  const url = progress.uploadUrl;
  if (!url) throw httpError('the YouTube upload session was lost; it starts again', 'transient');
  const chunk = from > 0 ? file.bytes.subarray(from) : file.bytes;
  const response = await http.request<{ id?: string }>({
    method: 'PUT',
    url,
    headers: {
      'content-type': file.mime,
      ...(from > 0 ? { 'content-range': `bytes ${from}-${total - 1}/${total}` } : {}),
    },
    body: chunk,
    bearer: input.token,
    timeoutMs: 30 * 60_000,
    accept: [308],
    what: 'YouTube upload',
  });
  if (response.status === 308) {
    throw httpError(
      'YouTube received only part of the video; the upload resumes next attempt',
      'transient',
    );
  }
  const id = response.body?.id;
  if (!id) throw fail('YouTube finished the upload but returned no video id');
  progress.videoId = id;
  await save();
  input.log(`youtube: uploaded video ${id} (${input.youtube.privacyStatus})`);
  return done(id);
}
