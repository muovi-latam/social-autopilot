import type {
  KitCopy,
  KitFile,
  Platform,
  PostDetail,
  PostingKit,
  RenderSet,
} from '@social-autopilot/core';
import { MUSIC_LIBRARY_NOTE, zonedParts } from '@social-autopilot/core';
import type { PlatformLimits } from '../drafts/platformLimits.js';
import { PERMALINK_DOMAINS, openLink } from './platformLinks.js';
import { isSafeEntryName } from './zip.js';

/**
 * The "post it" kit of a post's latest version: its rendered files with download names, every
 * piece of text to copy (each with its own button), short platform tips (numbers from
 * skills/_lib/platforms.json, and the scheduling and music facts of issue #46 with the pages
 * they come from), and "Open in <platform>": the platform's own page, with the text copied on
 * the way. Pure: no database, no file reads.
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
      "Add the music in the app's own sound picker (the suggestion is next to the Open button); keep it under the voice.",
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
  tips.push(...schedulingTips(post));
  if (format === 'video' && content.music && platform === 'tiktok') tips.push(TIKTOK_MUSIC_FACT);
  if (render?.aiBadge) {
    tips.push(
      "It has AI-generated media: keep the disclosure in the text and turn on the platform's AI label if it has one.",
    );
  }
  return tips;
}

/**
 * Scheduling in the platform's own tool, from its help pages, checked on 2026-12-23 (issue #46):
 * - LinkedIn, https://www.linkedin.com/help/linkedin/answer/a1347212 and a1419179;
 * - YouTube, https://support.google.com/youtube/answer/1270709 (the Visibility step).
 * Business Suite, X and TikTok Studio refused automated reads of their help pages, so their
 * tips name no limit.
 */
export const SCHEDULING_FACTS = {
  linkedinPersonal:
    'LinkedIn: a post on your own profile can be scheduled from 10 minutes to 3 months ahead.',
  linkedinCompany:
    'LinkedIn company page: admins can schedule a post from 1 hour to 3 months ahead; a post with several photos cannot be scheduled.',
  youtube: 'YouTube Studio: to schedule it, pick Schedule in the Visibility step.',
} as const;

/** TikTok's own help: https://ads.tiktok.com/help/article/commercial-music-library */
export const TIKTOK_MUSIC_FACT =
  'TikTok business accounts see only the Commercial Music Library: pick the closest sound there.';

const SCHEDULE_TOOL: Record<Platform, string> = {
  instagram: 'Meta Business Suite',
  facebook: 'Meta Business Suite',
  x: 'X',
  youtube: 'YouTube Studio',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok Studio',
};

function schedulingTips(post: PostDetail): string[] {
  const tips: string[] = [];
  if (post.platform === 'linkedin') {
    tips.push(SCHEDULING_FACTS.linkedinPersonal, SCHEDULING_FACTS.linkedinCompany);
  } else if (post.platform === 'youtube') {
    tips.push(SCHEDULING_FACTS.youtube);
  } else {
    // No number: the limits of these tools are not confirmed (see SCHEDULING_FACTS).
    tips.push(
      `If ${SCHEDULE_TOOL[post.platform]} offers to schedule it, check its own limits there.`,
    );
  }
  tips.push(
    `Scheduled it in ${SCHEDULE_TOOL[post.platform]}? Mark it as scheduled here with the time you set, then confirm it with its link once it is up.`,
  );
  return tips;
}

/** The music note shown next to "Open in …": TikTok's is confirmed, the others are hedged. */
export const musicNoteFor = (platform: Platform): string =>
  platform === 'tiktok' ? TIKTOK_MUSIC_FACT : MUSIC_LIBRARY_NOTE;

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
  // What "Open in …" copies: the first post of a thread, the caption or post, or a video's
  // description (YouTube asks for the title first, which has its own copy button).
  const first = copy.find((c) => c.id !== 'title') ?? copy[0] ?? null;
  const elsewhere = post.scheduledElsewhere;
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
    open: {
      ...openLink(post.platform, first?.text ?? ''),
      copyId: first?.id ?? null,
    },
    canSchedule: notReady === null && !elsewhere,
    scheduledElsewhere: elsewhere,
    permalinkDomains: [...PERMALINK_DOMAINS[post.platform]],
    music: post.format === 'video' ? (version.content.music ?? null) : null,
    musicNote:
      post.format === 'video' && version.content.music ? musicNoteFor(post.platform) : null,
  };
}

/**
 * The text file of one post in the week's zip (issue #46): every piece of text to copy, under
 * its label, X thread parts numbered, the alt texts, the music suggestion of a video and the
 * tips. CRLF line ends, so Notepad shows it as well as any Mac or Linux editor.
 */
export function kitText(
  kit: PostingKit,
  input: { timeZone: string; topicTitle: string | null; platformName: string },
): string {
  const lines: string[] = [];
  const when = kit.scheduledAt
    ? (() => {
        const p = zonedParts(kit.scheduledAt, input.timeZone);
        return `${p.date} ${p.time} (${input.timeZone})`;
      })()
    : 'no time set';
  lines.push(`${input.platformName} ${kit.format}, ${when}`);
  if (input.topicTitle) lines.push(`Topic: ${input.topicTitle}`);
  lines.push(`Version ${kit.versionNumber}`);
  if (kit.scheduledElsewhere) {
    const p = zonedParts(kit.scheduledElsewhere.scheduledFor, input.timeZone);
    lines.push(`Scheduled on the platform for ${p.date} ${p.time} (${input.timeZone})`);
  }
  for (const item of kit.copy) {
    lines.push('', `== ${item.label} ==`, item.text);
  }
  if (kit.music) {
    lines.push(
      '',
      "== Music (pick it in the app's own sound picker) ==",
      `Mood: ${kit.music.mood}`,
      `Tempo: ${kit.music.tempo}`,
      `Genre: ${kit.music.genre}`,
      `Search for: ${kit.music.searchTerms.join('; ')}`,
    );
    if (kit.music.note) lines.push(kit.music.note);
    if (kit.musicNote) lines.push(kit.musicNote);
  }
  if (kit.files.length > 0) {
    lines.push('', '== Files ==', ...kit.files.map((f) => f.name));
  }
  if (kit.tips.length > 0) {
    lines.push('', '== Tips ==', ...kit.tips.map((t) => `- ${t}`));
  }
  lines.push('', `Post it from: ${kit.open.url.split('?')[0]}`);
  return `${lines.join('\r\n')}\r\n`;
}
