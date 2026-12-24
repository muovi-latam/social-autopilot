import type { Readable } from 'node:stream';
import type { Platform, PostDetail, PostingKit, ToPostItem } from '@social-autopilot/core';
import { zonedParts, zonedToUtc } from '@social-autopilot/core';
import type { PlatformLimits } from '../drafts/platformLimits.js';
import { buildPostingKit, kitText, safeSegment } from './kit.js';
import type { StreamEntry } from './zipStream.js';
import { isSafeEntryPath } from './zipStream.js';

/**
 * "Download all for this week" (issue #46): one zip of everything to post by hand in the
 * brand's week (Monday 00:00 to Monday 00:00 in its time zone), built from the files already
 * rendered. Nothing is rendered or generated here.
 *
 *   week-2026-01-12/
 *     README.txt                                  every post, in order, with its folder
 *     2026-01-13-tue/                             one folder per day
 *       1830-pipes-freeze-first/                  one per post: time and topic
 *         instagram-carousel-1a2b3c4d/            one per platform
 *           text.txt                              every text to copy (kit.ts, kitText)
 *           2026-01-13-instagram-carousel-1a2b3c4d-v2-slide-01.png
 *
 * Every part is lower-case ASCII letters, digits and dashes, so the names are the same on
 * Windows, macOS and Linux (zipStream.ts checks each one).
 */

const WEEKDAY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const PLATFORM_NAMES: Record<Platform, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
};

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** The instants the brand's week covers. */
export function weekRange(weekStart: string, timeZone: string): { from: Date; to: Date } {
  return {
    from: new Date(zonedToUtc(weekStart, '00:00', timeZone)),
    to: new Date(zonedToUtc(addDays(weekStart, 7), '00:00', timeZone)),
  };
}

export const weekArchiveName = (weekStart: string) => `posts-week-${weekStart}.zip`;

export interface WeekPost {
  item: ToPostItem;
  post: PostDetail;
}

export interface WeekArchive {
  entries: StreamEntry[];
  /** The kits, for the checks before streaming. */
  kits: PostingKit[];
}

/** The zip's entries; `openFile` reads a rendered file (called when the zip is written). */
export function weekArchiveEntries(input: {
  weekStart: string;
  timeZone: string;
  posts: readonly WeekPost[];
  limits: PlatformLimits | null;
  openFile: (fileId: string) => Promise<Readable>;
}): WeekArchive {
  const root = `week-${input.weekStart}`;
  const entries: StreamEntry[] = [];
  const kits: PostingKit[] = [];
  const readme: string[] = [
    `Posts to put up by hand, week of ${input.weekStart}, times in ${input.timeZone}.`,
    'Each folder has the files and a text.txt with every text to copy.',
    '',
  ];
  for (const { item, post } of input.posts) {
    const kit = buildPostingKit({ post, timeZone: input.timeZone, limits: input.limits });
    if (!kit) continue;
    kits.push(kit);
    const at = zonedParts(item.scheduledAt, input.timeZone);
    const weekday = WEEKDAY[new Date(`${at.date}T00:00:00Z`).getUTCDay()] ?? 'day';
    const day = `${at.date}-${weekday}`;
    const postFolder = `${at.time.replace(':', '')}-${
      safeSegment(item.topicTitle ?? 'post')
        .slice(0, 30)
        .replace(/-+$/, '') || 'post'
    }`;
    const platformFolder = [
      safeSegment(post.platform),
      safeSegment(post.format),
      safeSegment(post.id.slice(0, 8)),
    ].join('-');
    const folder = `${root}/${day}/${postFolder}/${platformFolder}`;
    const name = PLATFORM_NAMES[post.platform];
    entries.push({
      name: `${folder}/text.txt`,
      data: Buffer.from(
        kitText(kit, { timeZone: input.timeZone, topicTitle: item.topicTitle, platformName: name }),
        'utf8',
      ),
    });
    for (const file of kit.files) {
      entries.push({ name: `${folder}/${file.name}`, open: () => input.openFile(file.fileId) });
    }
    readme.push(
      `${at.date} ${at.time}  ${name} ${post.format}  ${item.topicTitle ?? item.excerpt}`,
      `    ${day}/${postFolder}/${platformFolder}/` +
        (item.scheduledElsewhere ? '  (scheduled on the platform: confirm it once it is up)' : ''),
    );
  }
  for (const entry of entries) {
    if (!isSafeEntryPath(entry.name))
      throw new Error(`unsafe path in the week's zip: ${entry.name}`);
  }
  entries.unshift({
    name: `${root}/README.txt`,
    data: Buffer.from(`${readme.join('\r\n')}\r\n`, 'utf8'),
  });
  return { entries, kits };
}
