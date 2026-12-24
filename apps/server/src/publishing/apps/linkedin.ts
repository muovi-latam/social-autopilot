import { GraphError } from '../meta/graph.js';
import type { AppHttp } from './http.js';
import { httpError } from './http.js';
import type { AppPublishInput, AppPublishOutcome, LinkedInProgress } from './publish.js';
import { fail } from './publish.js';

/**
 * A post on the person's own LinkedIn profile through the company's own LinkedIn app (issue #46,
 * part C). Company pages are not possible with a self-serve app: they need the vetted Community
 * Management API, so they stay manual. Checked on 2026-12-23:
 *
 * - `POST https://api.linkedin.com/rest/posts` with `Linkedin-Version: YYYYMM` and
 *   `X-Restli-Protocol-Version: 2.0.0`; body `author`, `commentary`, `visibility`,
 *   `distribution` (`feedDistribution`, `targetEntities`, `thirdPartyDistributionChannels`),
 *   `lifecycleState: PUBLISHED`, `isReshareDisabledByAuthor`; media in `content.media.id`
 *   (`urn:li:image:…`, `urn:li:video:…`, `urn:li:document:…`); "a 201 response and the response
 *   header x-restli-id contains the Post ID"; the permission table lists `w_member_social`
 *   ("Post, comment, and like posts on behalf of an authenticated member") with no approval
 *   note. The examples use organization authors; a member author (`urn:li:person:<sub>`) is
 *   what that permission covers, but no example shows it
 *   (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api).
 * - Images: `POST /rest/images?action=initializeUpload` with `initializeUploadRequest.owner`
 *   ("a person(urn:li:person:123)") → `uploadUrl` and `image`; `w_member_social` may call it
 *   but is "write-only" (no GET of images)
 *   (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api);
 *   "Use a PUT method to upload the image", with the OAuth token in the `Authorization` header
 *   (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/vector-asset-api).
 * - Several images: `content.multiImage.images[{ id, altText }]`, "minimum of 2 images and
 *   maximum of 20" (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/multiimage-post-api).
 * - Video: `POST /rest/videos?action=initializeUpload` with `owner`, `fileSizeBytes`,
 *   `uploadCaptions`, `uploadThumbnail` → `video`, `uploadToken`, `uploadInstructions[]`
 *   (`uploadUrl`, `firstByte`, `lastByte`); `PUT` each part, the `ETag` response header is the
 *   part id; `POST /rest/videos?action=finalizeUpload` with `video`, `uploadToken`,
 *   `uploadedPartIds` in order; `GET /rest/videos/{urn}` reports `status` (`PROCESSING`,
 *   `AVAILABLE`, `PROCESSING_FAILED`…) (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api).
 *   The video part upload "shouldn't include an OAuth token in the 'Authorization' header"
 *   (vector-asset-api). If the status read is refused (the permission is write-only), the post
 *   is created anyway after the upload is finalized.
 * - Documents (`urn:li:document:…`, PDF and Office files) are documented too, but the renderer
 *   makes images and videos only, so no document is ever sent.
 * - Commentary is "little" text: reserved characters "need to be escaped with a backslash";
 *   `#word` is a hashtag (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/little-text-format).
 * - Reading posts back needs `r_member_social`, "restricted" to approved apps: a resumed attempt
 *   cannot look for a post it may have made, so it stops with a note instead of posting twice.
 */

const API = 'https://api.linkedin.com/rest';
export const VIDEO_POLL_MS = 10_000;
export const VIDEO_POLL_TRIES = 30;
export const MULTI_IMAGE_MAX = 20;

/** Escapes little-text reserved characters; a `#word` stays a hashtag. */
export function linkedInCommentary(text: string): string {
  return text.replace(/[|{}@[\]()<>\\*_~#]/g, (char, offset: number) => {
    if (char === '#' && /[\p{L}\p{N}_]/u.test(text[offset + 1] ?? '')) return char;
    return `\\${char}`;
  });
}

const headers = (version: string) => ({
  'linkedin-version': version,
  'x-restli-protocol-version': '2.0.0',
});

interface Value<T> {
  value?: T;
}

/** The post body sent to /rest/posts. */
export function linkedInPostBody(
  input: Pick<AppPublishInput, 'text' | 'title' | 'altTexts'> & { author: string },
  media: { images?: string[]; video?: string },
) {
  const content =
    media.video !== undefined
      ? { media: { id: media.video, ...(input.title ? { title: input.title } : {}) } }
      : media.images && media.images.length === 1
        ? { media: { id: media.images[0] } }
        : media.images && media.images.length > 1
          ? {
              multiImage: {
                images: media.images.map((id, i) => ({
                  id,
                  ...(input.altTexts[i] ? { altText: input.altTexts[i] } : {}),
                })),
              },
            }
          : null;
  return {
    author: input.author,
    commentary: linkedInCommentary(input.text),
    visibility: 'PUBLIC',
    distribution: {
      feedDistribution: 'MAIN_FEED',
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    ...(content ? { content } : {}),
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
}

export async function publishToLinkedIn(
  http: AppHttp,
  input: AppPublishInput,
): Promise<AppPublishOutcome> {
  const author = `urn:li:person:${input.profile.id}`;
  const version = input.linkedinVersion;
  const progress: LinkedInProgress = { ...(input.progress.linkedin ?? {}) };
  const save = async () => {
    input.progress = { ...input.progress, linkedin: { ...progress } };
    await input.saveProgress(input.progress);
  };
  const outcome = (urn: string): AppPublishOutcome => ({
    externalId: urn,
    // LinkedIn's API pages give no permalink for a post; the id is kept.
    permalink: null,
    note: null,
  });
  if (progress.postUrn) return outcome(progress.postUrn);
  if (progress.createStartedAt) {
    throw fail(
      `a LinkedIn post may have been created at ${progress.createStartedAt} without its id coming back; ` +
        'check the profile before retrying: this app cannot read posts back (r_member_social is restricted)',
    );
  }

  const images = input.files.filter((f) => f.kind === 'image');
  const videos = input.files.filter((f) => f.kind === 'video');
  if (videos.length > 1 || (videos.length === 1 && images.length > 0)) {
    throw fail('a LinkedIn post takes one video, or images: not both');
  }
  if (images.length > MULTI_IMAGE_MAX) {
    throw fail(
      `a LinkedIn post takes at most ${MULTI_IMAGE_MAX} images; this one has ${images.length}`,
    );
  }
  if (input.format !== 'text' && input.files.length === 0) {
    throw fail('this version has no rendered media to post');
  }

  const media: { images?: string[]; video?: string } = {};
  if (images.length > 0) {
    const urns = [...(progress.images ?? [])];
    for (const [i, file] of images.entries()) {
      if (urns[i]) continue;
      const opened = await input.readFile(file.fileId);
      const init = await http.request<
        Value<{ uploadUrl?: string; image?: string }> & { uploadUrl?: string; image?: string }
      >({
        method: 'POST',
        url: `${API}/images?action=initializeUpload`,
        headers: headers(version),
        json: { initializeUploadRequest: { owner: author } },
        bearer: input.token,
        what: 'LinkedIn image upload start',
      });
      const v = init.body?.value ?? init.body ?? {};
      if (!v.uploadUrl || !v.image) throw fail('LinkedIn returned no image upload address');
      await http.request({
        method: 'PUT',
        url: v.uploadUrl,
        headers: { 'content-type': opened.mime },
        body: opened.bytes,
        bearer: input.token,
        timeoutMs: 10 * 60_000,
        what: 'LinkedIn image upload',
      });
      urns[i] = v.image;
      progress.images = urns;
      await save();
    }
    media.images = urns.filter((u): u is string => typeof u === 'string');
  }

  const [video] = videos;
  if (video) {
    if (!progress.video) {
      const opened = await input.readFile(video.fileId);
      const init = await http.request<
        Value<{
          video?: string;
          uploadToken?: string;
          uploadInstructions?: { uploadUrl?: string; firstByte?: number; lastByte?: number }[];
        }>
      >({
        method: 'POST',
        url: `${API}/videos?action=initializeUpload`,
        headers: headers(version),
        json: {
          initializeUploadRequest: {
            owner: author,
            fileSizeBytes: opened.bytes.length,
            uploadCaptions: false,
            uploadThumbnail: false,
          },
        },
        bearer: input.token,
        what: 'LinkedIn video upload start',
      });
      const v = init.body?.value ?? {};
      const parts = v.uploadInstructions ?? [];
      if (!v.video || parts.length === 0) throw fail('LinkedIn returned no video upload address');
      const etags: string[] = [];
      for (const part of parts) {
        if (
          !part.uploadUrl ||
          typeof part.firstByte !== 'number' ||
          typeof part.lastByte !== 'number'
        ) {
          throw fail('LinkedIn returned an incomplete video upload instruction');
        }
        const put = await http.request({
          method: 'PUT',
          url: part.uploadUrl,
          headers: { 'content-type': 'application/octet-stream' },
          body: opened.bytes.subarray(part.firstByte, part.lastByte + 1),
          timeoutMs: 10 * 60_000,
          what: 'LinkedIn video part upload',
        });
        const etag = put.headers.get('etag');
        if (!etag) throw httpError('LinkedIn returned no ETag for a video part', 'transient');
        etags.push(etag);
      }
      await http.request({
        method: 'POST',
        url: `${API}/videos?action=finalizeUpload`,
        headers: headers(version),
        json: {
          finalizeUploadRequest: {
            video: v.video,
            uploadToken: v.uploadToken ?? '',
            uploadedPartIds: etags,
          },
        },
        bearer: input.token,
        what: 'LinkedIn video upload finish',
      });
      progress.video = v.video;
      await save();
    }
    await waitForVideo(http, input, progress.video);
    media.video = progress.video;
  }

  progress.createStartedAt = input.now().toISOString();
  await save();
  let created;
  try {
    created = await http.request({
      method: 'POST',
      url: `${API}/posts`,
      headers: headers(version),
      json: linkedInPostBody({ ...input, author }, media),
      bearer: input.token,
      what: 'LinkedIn post',
    });
  } catch (error) {
    // Refused outright (4xx other than a timeout): nothing was created, the next try may post.
    if (error instanceof GraphError && !error.details.ambiguous && error.details.status !== null) {
      delete progress.createStartedAt;
      await save();
    }
    throw error;
  }
  const urn = created.headers.get('x-restli-id');
  if (!urn) {
    throw fail('LinkedIn created the post but returned no id (x-restli-id); check the profile');
  }
  progress.postUrn = urn;
  await save();
  input.log(`linkedin: posted ${urn}`);
  return outcome(urn);
}

async function waitForVideo(http: AppHttp, input: AppPublishInput, urn: string) {
  for (let i = 0; i < VIDEO_POLL_TRIES; i++) {
    let status: string | undefined;
    try {
      const read = await http.request<{ status?: string }>({
        method: 'GET',
        url: `${API}/videos/${encodeURIComponent(urn)}`,
        headers: headers(input.linkedinVersion),
        bearer: input.token,
        what: 'LinkedIn video status',
      });
      status = read.body?.status;
    } catch (error) {
      if (error instanceof GraphError && error.kind === 'permission') {
        input.log('linkedin: the video status cannot be read with w_member_social; posting');
        return;
      }
      throw error;
    }
    if (status === 'AVAILABLE') return;
    if (status === 'PROCESSING_FAILED') throw fail('LinkedIn could not process the video');
    await input.sleep(VIDEO_POLL_MS);
  }
  throw httpError(
    'LinkedIn is still processing the video; the post is tried again later',
    'transient',
  );
}
