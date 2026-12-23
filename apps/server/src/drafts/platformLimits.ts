import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { Platform, PostFormat } from '@social-autopilot/core';
import { platformSchema } from '@social-autopilot/core';
import { REPO_ROOT } from '../config.js';

/**
 * Platform limits, read from skills/_lib/platforms.json: the single source of truth that the
 * skills' linter (lint_post.py) also reads. No number is copied into this code: the drafter
 * looks limits up by name, and every limit keeps its `verified` mark. As in the linter, a
 * verified limit is an error when broken and an unverified one only a warning.
 */

export const PLATFORMS_FILE = resolve(REPO_ROOT, 'skills', '_lib', 'platforms.json');

const limitEntrySchema = z.looseObject({
  value: z.unknown(),
  unit: z.string().optional(),
  verified: z.boolean().default(false),
  source_url: z.string().nullable().optional(),
  note: z.string().optional(),
});
export type LimitEntry = z.infer<typeof limitEntrySchema>;

const platformEntrySchema = z.looseObject({
  default_format: z.string(),
  formats: z.record(z.string(), z.record(z.string(), limitEntrySchema)),
  media: z.record(z.string(), limitEntrySchema).default({}),
});

export const platformsFileSchema = z
  .looseObject({
    version: z.number(),
    checked: z.string(),
    platforms: z.record(z.string(), platformEntrySchema),
  })
  .superRefine((file, ctx) => {
    for (const platform of platformSchema.options) {
      if (!file.platforms[platform]) {
        ctx.addIssue({
          code: 'custom',
          path: ['platforms', platform],
          message: `no entry for ${platform}`,
        });
      }
    }
  });
export type PlatformLimits = z.infer<typeof platformsFileSchema>;

export async function loadPlatformLimits(path: string = PLATFORMS_FILE): Promise<PlatformLimits> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `Cannot read platform limits ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const parsed = platformsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid platform limits ${path}: ${problems}`);
  }
  return parsed.data;
}

/** A numeric limit and whether an official page confirmed it. */
export interface NumericLimit {
  value: number;
  verified: boolean;
  unit: string | null;
}

const numeric = (entry: LimitEntry | undefined): NumericLimit | null =>
  entry && typeof entry.value === 'number'
    ? { value: entry.value, verified: entry.verified, unit: entry.unit ?? null }
    : null;

/**
 * Which platforms.json text format a post's text is checked against. The names come from
 * the file; only the choice of name per platform and post format lives here.
 */
export function textFormatKey(platform: Platform, format: PostFormat, thread: boolean): string {
  switch (platform) {
    case 'instagram':
      return 'caption';
    case 'facebook':
    case 'linkedin':
      return 'post';
    case 'x':
      return thread ? 'thread' : 'post';
    case 'tiktok':
      return format === 'carousel' ? 'photo_description' : 'caption';
    case 'youtube':
      return 'description';
  }
}

/** The media limit that caps a carousel's slides on each platform, by its name in the file. */
const CAROUSEL_LIMIT_KEY: Partial<Record<Platform, string>> = {
  instagram: 'carousel_max_items',
  tiktok: 'photo_max_items',
  linkedin: 'document_max_pages',
};

export interface TextLimits {
  formatKey: string;
  maxChars: NumericLimit | null;
  maxHashtags: NumericLimit | null;
  /** A lower hashtag cap announced but not confirmed on an official page. */
  hashtagCapAnnounced: NumericLimit | null;
  maxMentions: NumericLimit | null;
  /** Roughly what shows before "more"; unverified everywhere, used as guidance only. */
  visibleChars: NumericLimit | null;
}

export function textLimits(limits: PlatformLimits, platform: Platform, formatKey: string) {
  const format = limits.platforms[platform]?.formats[formatKey] ?? {};
  return {
    formatKey,
    maxChars: numeric(format.max_chars),
    maxHashtags: numeric(format.max_hashtags),
    hashtagCapAnnounced: numeric(format.hashtag_cap_announced),
    maxMentions: numeric(format.max_mentions),
    visibleChars: numeric(format.visible_chars),
  } satisfies TextLimits;
}

/** YouTube's title limit (the title of a Short or a video). */
export const titleLimit = (limits: PlatformLimits, platform: Platform): NumericLimit | null =>
  numeric(limits.platforms[platform]?.formats.title?.max_chars);

export function carouselLimit(limits: PlatformLimits, platform: Platform): NumericLimit | null {
  const key = CAROUSEL_LIMIT_KEY[platform];
  return key ? numeric(limits.platforms[platform]?.media[key]) : null;
}

/** X's weights, from the file: URLs, emoji and characters outside the light ranges. */
export function xWeights(limits: PlatformLimits) {
  const post = limits.platforms.x?.formats.post ?? {};
  const weight = (key: string) => numeric(post[key])?.value ?? null;
  return { url: weight('url_weight'), emoji: weight('emoji_weight'), cjk: weight('cjk_weight') };
}

// --- Counting, as lint_post.py counts ---------------------------------------------

const URL_RE = /https?:\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"]*/giu;
const EMOJI_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}](?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])?(?:\u200d[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]\u{FE0F}?)*/gu;
// Code points that weigh 1 in X's count (docs.x.com, counting characters).
const X_LIGHT_RANGES: [number, number][] = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];

/**
 * X's weighted length. A weight missing from the file means the text cannot be measured the
 * X way, and the caller gets null rather than a guess.
 */
export function xWeightedLength(
  text: string,
  weights: { url: number | null; emoji: number | null; cjk: number | null },
): number | null {
  if (weights.url === null || weights.emoji === null || weights.cjk === null) return null;
  let length = 0;
  let rest = text.replace(URL_RE, () => {
    length += weights.url ?? 0;
    return '';
  });
  rest = rest.replace(EMOJI_RE, () => {
    length += weights.emoji ?? 0;
    return '';
  });
  for (const ch of rest.normalize('NFC')) {
    const cp = ch.codePointAt(0) ?? 0;
    length += X_LIGHT_RANGES.some(([a, b]) => cp >= a && cp <= b) ? 1 : weights.cjk;
  }
  return length;
}

/** The length of `text` in a limit's unit: weighted for X, UTF-16 for TikTok, else code points. */
export function measure(
  text: string,
  platform: Platform,
  limits: PlatformLimits,
): { length: number; unit: string } {
  if (platform === 'x') {
    const weighted = xWeightedLength(text, xWeights(limits));
    if (weighted !== null) return { length: weighted, unit: 'weighted chars' };
  }
  if (platform === 'tiktok') return { length: text.length, unit: 'UTF-16 units' };
  return { length: [...text].length, unit: 'chars' };
}

export const HASHTAG_RE = /(?<=^|\s)#[^\s#.,;:!?()[\]{}"']+/gu;
export const MENTION_RE = /(?<=^|[\s(])@[A-Za-z0-9_.]*[A-Za-z0-9_]/g;
