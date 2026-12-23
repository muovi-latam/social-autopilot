import type {
  KitCopy,
  KitFile,
  Platform,
  PostDetail,
  PostingKit,
  RenderSet,
} from '@social-autopilot/core';
import { zonedParts } from '@social-autopilot/core';
import type { PlatformLimits } from '../drafts/platformLimits.js';
import { PERMALINK_DOMAINS, composeLink } from './platformLinks.js';
import { isSafeEntryName } from './zip.js';

/**
 * The "post it" kit of a post's latest version: its rendered files with download names, every
 * piece of text to copy (each with its own button), short platform tips (numbers from
 * skills/_lib/platforms.json), and the platform's own compose page where it documents one.
 * Pure: no database, no file reads.
 */

type Version = PostDetail['versions'][number];

const EXT: Record<string, string> = { 'image/png': 'png', 'video/mp4': 'mp4' };
const pad2 = (n: number) => String(n).padStart(2, '0');

/** Lower-case letters, digits and single dashes; never empty. */
export function safeSegment(value: string): string {
  const cleaned = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || 'x';
}

/** `2026-01-13-instagram-carousel-1a2b3c4d-v2`: date, platform, format, post, version. */
export function kitBaseName(post: PostDetail, version: Version, timeZone: string): string {
  const date = post.scheduledAt ? zonedParts(post.scheduledAt, timeZone).date : 'unscheduled';
  return [
    safeSegment(date),
    safeSegment(post.platform),
    safeSegment(post.format),
    safeSegment(post.id.slice(0, 8)),
    `v${version.versionNumber}`,
  ].join('-');
}

/** The version's latest finished render, or null. */
export const renderOf = (post: PostDetail, version: Version): RenderSet | null =>
  post.renders.find((s) => s.postVersionId === version.id && s.status === 'done') ?? null;

export function kitFiles(post: PostDetail, version: Version, timeZone: string): KitFile[] {
  const render = renderOf(post, version);
  if (!render) return [];
  const base = kitBaseName(post, version, timeZone);
  const files = [...render.files].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
  const numbered = files.length > 1;
  return files.map((file, i) => {
    const ext = EXT[file.mime] ?? 'bin';
    const label = file.kind === 'video' ? 'video' : post.format === 'carousel' ? 'slide' : 'image';
    const name = numbered ? `${base}-${label}-${pad2(i + 1)}.${ext}` : `${base}.${ext}`;
    if (!isSafeEntryName(name)) throw new Error(`unsafe kit file name: ${name}`);
    return {
      fileId: file.id,
      name,
      kind: file.kind,
      mime: file.mime,
      index: file.index,
      sizeBytes: file.sizeBytes,
    };
  });
}

/** `0:00 Intro` / `00:00 - Intro` / `1:02:03 Outro` lines of a description, in order. */
export function parseChapters(text: string): { at: string; title: string }[] {
  const chapters: { at: string; title: string }[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[-–—:]?\s+(\S.*)$/u.exec(line);
    if (match?.[1] && match[2]) chapters.push({ at: match[1], title: match[2].trim() });
  }
  return chapters;
}

const seconds = (at: string) => at.split(':').reduce((total, part) => total * 60 + Number(part), 0);

/** Why YouTube would not show these chapters, per platforms.json; empty when they are fine. */
export function chapterProblems(
  chapters: readonly { at: string }[],
  rules: { first: string; minCount: number; minSeconds: number },
): string[] {
  if (chapters.length === 0) return [];
  const problems: string[] = [];
  if (seconds(chapters[0]?.at ?? '') !== seconds(rules.first)) {
    problems.push(`the first chapter must start at ${rules.first}`);
  }
  if (chapters.length < rules.minCount) problems.push(`at least ${rules.minCount} chapters`);
  for (let i = 1; i < chapters.length; i++) {
    const gap = seconds(chapters[i]?.at ?? '') - seconds(chapters[i - 1]?.at ?? '');
    if (gap < rules.minSeconds) {
      problems.push(`each chapter at least ${rules.minSeconds} seconds long`);
      break;
    }
  }
  return problems;
}

const tagsOf = (hashtags: readonly string[] | undefined) =>
  [...new Set((hashtags ?? []).map((t) => t.replace(/^#+/, '').trim()).filter(Boolean))].join(', ');

const ALT_IN_APP: ReadonlySet<Platform> = new Set(['instagram', 'facebook', 'x', 'linkedin']);

export function kitCopy(post: PostDetail, version: Version): KitCopy[] {
  const content = version.content;
  const copy: KitCopy[] = [];
  if (post.platform === 'x' && content.thread && content.thread.length > 1) {
    const of = content.thread.length;
    content.thread.forEach((text, i) =>
      copy.push({
        id: `post-${i + 1}`,
        label: `Post ${i + 1} of ${of}`,
        text,
        part: { n: i + 1, of },
      }),
    );
  } else if (post.platform === 'youtube') {
    if (content.title) copy.push({ id: 'title', label: 'Title', text: content.title });
    copy.push({ id: 'description', label: 'Description', text: content.text });
    const tags = tagsOf(content.hashtags);
    if (tags) copy.push({ id: 'tags', label: 'Tags', text: tags });
    const chapters = parseChapters(content.text);
    if (chapters.length > 0) {
      copy.push({
        id: 'chapters',
        label: 'Chapters',
        text: chapters.map((c) => `${c.at} ${c.title}`).join('\n'),
      });
    }
  } else {
    copy.push({
      id: 'text',
      label: post.platform === 'x' || post.platform === 'linkedin' ? 'Post' : 'Caption',
      text: content.text,
    });
  }
  if (content.firstComment) {
    copy.push({ id: 'first-comment', label: 'First comment', text: content.firstComment });
  }
  if (ALT_IN_APP.has(post.platform) && post.format !== 'video') {
    for (const slot of content.mediaPlan?.slots ?? []) {
      if (slot.alt)
        copy.push({ id: `alt-${slot.slot}`, label: `Alt text (${slot.slot})`, text: slot.alt });
    }
  }
  return copy;
}

/** A value of platforms.json, or null when the file or the entry is missing. */
function fact(
  limits: PlatformLimits | null,
  platform: Platform,
  where: { format: string; key: string } | { media: string },
): unknown {
  const entry = limits?.platforms[platform];
  if (!entry) return null;
  const found =
    'media' in where ? entry.media[where.media] : entry.formats[where.format]?.[where.key];
  return found?.value ?? null;
}

export function kitTips(
  post: PostDetail,
  version: Version,
  limits: PlatformLimits | null,
  render: RenderSet | null,
): string[] {
  const tips: string[] = [];
  const { platform, format } = post;
  const content = version.content;
  const hasAlt = (content.mediaPlan?.slots ?? []).some((s) => s.alt);
  const num = (value: unknown) => (typeof value === 'number' ? value : null);

  if (platform === 'x') {
    if (content.thread && content.thread.length > 1) {
      tips.push('Post part 1, then reply to your own post with each next part, in order.');
    }
    const max = num(fact(limits, 'x', { format: 'post', key: 'max_chars' }));
    if (max) tips.push(`Each post: up to ${max} weighted characters (a link counts as 23).`);
  }
  if (platform === 'youtube') {
    tips.push('Paste the title, the description and the tags into their own fields.');
    const shorts = num(fact(limits, 'youtube', { media: 'shorts_max_seconds' }));
    if (format === 'video' && shorts) tips.push(`A Short is at most ${shorts} seconds, vertical.`);
    const first = fact(limits, 'youtube', { media: 'chapters_first_timestamp' });
    const minCount = num(fact(limits, 'youtube', { media: 'chapters_min_count' }));
    const minSeconds = num(fact(limits, 'youtube', { media: 'chapters_min_seconds' }));
    if (typeof first === 'string' && minCount && minSeconds) {
      const problems = chapterProblems(parseChapters(content.text), {
        first,
        minCount,
        minSeconds,
      });
      if (problems.length > 0) {
        tips.push(`YouTube will not show these chapters: it needs ${problems.join(', ')}.`);
      }
    }
  }
  if (platform === 'instagram' && format === 'carousel') {
    const max = num(fact(limits, 'instagram', { media: 'carousel_max_items' }));
    tips.push(`Add the slides in their numbered order${max ? ` (at most ${max})` : ''}.`);
  }
  if (platform === 'linkedin' && format === 'carousel') {
    tips.push(
      'A LinkedIn carousel is a document (PDF) post: post the slides as images, or save them as one PDF first.',
    );
  }
  if (platform === 'facebook' && format === 'video') {
    const max = num(fact(limits, 'facebook', { media: 'reel_max_seconds' }));
    if (max) tips.push(`A Facebook Reel is at most ${max} seconds.`);
  }
  if (format === 'video' && platform !== 'youtube') {
    tips.push('Pick a cover frame that shows the hook.');
  }
  if (format === 'video' && content.music) {
    tips.push(
      "Add the music in the app's own sound picker (the suggestion is below); keep it under the voice.",
    );
  }
  if (
    fact(limits, platform, { format: defaultFormat(limits, platform), key: 'links_clickable' }) ===
    false
  ) {
    tips.push('Links in the text are not clickable here: point to the link in your profile.');
  }
  if (hasAlt && ALT_IN_APP.has(platform) && format !== 'video') {
    tips.push('Add the alt text below to each picture in the app.');
  }
  if (content.firstComment) tips.push('Add the first comment right after the post is up.');
  if (render?.aiBadge) {
    tips.push(
      "It has AI-generated media: keep the disclosure in the text and turn on the platform's AI label if it has one.",
    );
  }
  return tips;
}

const defaultFormat = (limits: PlatformLimits | null, platform: Platform) =>
  limits?.platforms[platform]?.default_format ?? 'post';

/** Whether the latest version can be marked as posted, and why not. */
export function readiness(post: PostDetail, version: Version): string | null {
  if (post.status === 'published') return 'It is already marked as posted.';
  if (post.status !== 'scheduled' && post.status !== 'approved') {
    return `The post is ${post.status}: approve its latest version first.`;
  }
  if (!version.approvals.some((a) => a.decision === 'approved')) {
    return `Version ${version.versionNumber} is not approved.`;
  }
  if ((version.review?.blocking.length ?? 0) > 0) {
    return `Version ${version.versionNumber} has blocking checks.`;
  }
  return null;
}

export function buildPostingKit(input: {
  post: PostDetail;
  timeZone: string;
  limits: PlatformLimits | null;
}): PostingKit | null {
  const { post, timeZone, limits } = input;
  const version = post.versions.at(-1);
  if (!version) return null;
  const render = renderOf(post, version);
  const files = kitFiles(post, version, timeZone);
  const copy = kitCopy(post, version);
  const notReady = readiness(post, version);
  const firstText = copy[0]?.id === 'title' ? version.content.text : (copy[0]?.text ?? '');
  return {
    postId: post.id,
    versionId: version.id,
    versionNumber: version.versionNumber,
    platform: post.platform,
    format: post.format,
    status: post.status,
    scheduledAt: post.scheduledAt,
    ready: notReady === null,
    notReadyReason: notReady,
    files,
    archiveName: files.length > 1 ? `${kitBaseName(post, version, timeZone)}.zip` : null,
    copy,
    tips: kitTips(post, version, limits, render),
    compose: composeLink(post.platform, firstText),
    permalinkDomains: [...PERMALINK_DOMAINS[post.platform]],
    music: post.format === 'video' ? (version.content.music ?? null) : null,
  };
}
