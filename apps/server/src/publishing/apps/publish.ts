import type { OwnAppPlatform, PostFormat, ProfileAccount } from '@social-autopilot/core';
import type { AppHttp } from './http.js';
import { httpError } from './http.js';
import { publishToLinkedIn } from './linkedin.js';
import { publishToX } from './x.js';
import { publishToYouTube } from './youtube.js';

/**
 * Publishing one approved version through the company's own YouTube, LinkedIn or X app
 * (issue #46, part C). The same rules as the Meta publisher (meta/publish.ts): nothing is ever
 * edited or deleted on the platform; every id the platform gives back is saved in `progress` as
 * soon as it exists, and the moment a create call that makes something public starts is saved
 * before the call, so an attempt resumed after a crash reuses what exists and never posts twice.
 * Where the platform offers no free way to look for a post that may already exist, a resumed
 * attempt that finds a create call started but no id stops with a note instead of posting
 * again.
 *
 * These platforms take the file itself (no public URL needed), so they work on a computer that
 * is not reachable from the internet.
 */

export interface AppMediaFile {
  fileId: string;
  kind: 'image' | 'video';
}

export interface OpenedFile {
  bytes: Buffer;
  mime: string;
}

export interface YouTubeProgress {
  /** The resumable upload session (its URL); kept so a resumed attempt asks how far it got. */
  uploadUrl?: string;
  uploadStartedAt?: string;
  videoId?: string;
}

export interface LinkedInProgress {
  images?: (string | null)[];
  video?: string;
  createStartedAt?: string;
  postUrn?: string;
}

export interface XProgress {
  mediaIds?: (string | null)[];
  /** The id of each part of the thread, in order. */
  postIds?: (string | null)[];
  /** When the create call of each part started. */
  startedAt?: (string | null)[];
}

export interface AppProgress {
  youtube?: YouTubeProgress;
  linkedin?: LinkedInProgress;
  x?: XProgress;
}

export interface YouTubeOptions {
  privacyStatus: 'public' | 'unlisted' | 'private';
  madeForKids: boolean | null;
}

export interface AppPublishInput {
  platform: OwnAppPlatform;
  format: PostFormat;
  text: string;
  title: string | null;
  /** X: the parts of a thread, in order (one part for a single post). */
  thread: string[] | null;
  hashtags: string[];
  altTexts: (string | null)[];
  files: AppMediaFile[];
  readFile(fileId: string): Promise<OpenedFile>;
  profile: ProfileAccount;
  token: string;
  youtube: YouTubeOptions;
  /** LinkedIn-Version, YYYYMM. */
  linkedinVersion: string;
  progress: AppProgress;
  saveProgress(progress: AppProgress): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  log(message: string): void;
}

export interface AppPublishOutcome {
  externalId: string | null;
  permalink: string | null;
  note: string | null;
}

export const fail = (message: string) => httpError(message, 'permanent');

export async function publishWithOwnApp(
  http: AppHttp,
  input: AppPublishInput,
): Promise<AppPublishOutcome> {
  if (input.platform === 'youtube') return publishToYouTube(http, input);
  if (input.platform === 'linkedin') return publishToLinkedIn(http, input);
  if (input.platform === 'x') return publishToX(http, input);
  throw fail(`no own-app publisher for ${String(input.platform)}`);
}
