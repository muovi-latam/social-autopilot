import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  Audience,
  BrandKit,
  Platform,
  PostContent,
  PostFormat,
  Signal,
  Template,
  Topic,
} from '@social-autopilot/core';
import { plannedTopicPayloadSchema, platformSchema } from '@social-autopilot/core';
import { DATA_BLOCK_RULES, dataBlock, escapeData } from '@social-autopilot/llm';
import { SLIDE_BODY_MAX_WORDS, SLIDE_HEADLINE_MAX_WORDS } from './checks.js';
import type { PlatformLimits } from './platformLimits.js';
import {
  carouselLimit,
  textFormatKey,
  textLimits,
  titleLimit,
  xWeights,
} from './platformLimits.js';

/**
 * The drafter's prompt. The system prompt is a versioned file (prompts/draft.v3.md) with the
 * platform's guidance (prompts/platforms/<platform>.md, distilled from the skills) and the
 * data-block rules filled in. Everything from outside the code (the brand kit, the topic, the
 * signals, a previous draft) goes into the user message inside data blocks.
 */

export const DRAFT_PROMPT_VERSION = 'draft.v3';

const PROMPTS_DIR = resolve(import.meta.dirname, '..', '..', 'prompts');

export async function loadDraftSystemPrompt(
  platform: Platform,
  version: string = DRAFT_PROMPT_VERSION,
): Promise<string> {
  if (!/^[a-z]+\.v\d+$/.test(version)) throw new Error(`invalid prompt version ${version}`);
  const platformName = platformSchema.parse(platform);
  const [text, guidance] = await Promise.all([
    readFile(resolve(PROMPTS_DIR, `${version}.md`), 'utf8'),
    readFile(resolve(PROMPTS_DIR, 'platforms', `${platformName}.md`), 'utf8'),
  ]);
  for (const placeholder of ['{{DATA_BLOCK_RULES}}', '{{PLATFORM_GUIDANCE}}']) {
    if (!text.includes(placeholder)) {
      throw new Error(`prompt ${version} has no ${placeholder} placeholder`);
    }
  }
  return text
    .replace('{{PLATFORM_GUIDANCE}}', guidance.trim())
    .replace('{{DATA_BLOCK_RULES}}', DATA_BLOCK_RULES);
}

/** The post format on a platform for a topic's format: X has no carousel, it gets a thread. */
export function postFormatFor(platform: Platform, topicFormat: PostFormat): PostFormat {
  return platform === 'x' && topicFormat === 'carousel' ? 'text' : topicFormat;
}

/**
 * The brand templates a draft may use: same format (an image template for a text post, which
 * may carry one picture) and a size for the platform.
 */
export function templatesFor(kit: BrandKit, platform: Platform, format: PostFormat): Template[] {
  const wanted = format === 'text' ? 'image' : format;
  return kit.templates.filter((t) => t.format === wanted && t.sizes[platform] !== undefined);
}

/** One usable library item as the drafter sees it: what it shows, never where it is stored. */
export interface LibraryEntry {
  kind: 'image' | 'video';
  tags: string[];
  alt: string | null;
}

/** What the media plan of this draft may use. */
export interface DraftMedia {
  /** Whether a slot may be `generate` (the media step for this format is on). */
  generate: boolean;
  /** A bounded sample of the brand's usable library items, newest first. */
  library: readonly LibraryEntry[];
  /** How many usable items the library holds in all (the sample may be shorter). */
  libraryTotal: number;
}

export interface DraftPromptInput {
  brandName: string;
  kit: BrandKit;
  topic: Topic;
  audience: Audience | null;
  platform: Platform;
  format: PostFormat;
  signals: readonly Signal[];
  limits: PlatformLimits;
  media: DraftMedia;
  /** For a redraft: the version to change and what the person asked for. */
  previous?: { content: PostContent; templateId: string | null; instruction: string };
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** The limits that apply, in words, from platforms.json. */
function describeLimits(input: DraftPromptInput): string[] {
  const { platform, format, limits } = input;
  const lines: string[] = [];
  const verified = (v: boolean) => (v ? '' : ' (unverified)');
  const textKey = textFormatKey(platform, format, false);
  const text = textLimits(limits, platform, textKey);
  if (text.maxChars) {
    lines.push(
      `- text: at most ${text.maxChars.value} ${text.maxChars.unit ?? 'characters'}${verified(text.maxChars.verified)}` +
        (platform === 'x' ? ' per post' : ''),
    );
  }
  if (platform === 'x') {
    const w = xWeights(limits);
    if (w.url !== null) lines.push(`- X counts every link as ${w.url}, emoji as ${w.emoji ?? '?'}`);
  }
  if (text.visibleChars) {
    lines.push(`- about ${text.visibleChars.value} characters show before "more"`);
  }
  if (text.maxHashtags) lines.push(`- at most ${text.maxHashtags.value} hashtags`);
  if (text.hashtagCapAnnounced) {
    lines.push(
      `- a cap of ${text.hashtagCapAnnounced.value} hashtags was announced: stay under it`,
    );
  }
  if (text.maxMentions) lines.push(`- at most ${text.maxMentions.value} mentions`);
  const title = titleLimit(limits, platform);
  if (platform === 'youtube' && title) lines.push(`- title: at most ${title.value} characters`);
  if (format === 'carousel') {
    const max = carouselLimit(limits, platform);
    if (max) lines.push(`- at most ${max.value} slides on ${platform}`);
    lines.push(
      `- each slide: a headline of at most ${SLIDE_HEADLINE_MAX_WORDS} words and at most ${SLIDE_BODY_MAX_WORDS} words under it`,
    );
  }
  return lines;
}

function describeTemplates(templates: Template[], platform: Platform): string {
  if (templates.length === 0) {
    return 'No template fits: set template_id to null and leave slots empty; the post is text only, with no picture.';
  }
  return templates
    .map((t) => {
      const size = t.sizes[platform];
      const slots = t.text_slots.map((s) => `${s.id} (${s.max_chars} chars)`).join(', ');
      const extra = [
        t.slides ? `${t.slides.min} to ${t.slides.max} slides` : null,
        t.max_duration_seconds ? `up to ${t.max_duration_seconds} s` : null,
      ].filter(Boolean);
      return `- ${t.id}: ${t.name}; ${size?.width}x${size?.height}; text slots ${slots}${extra.length ? `; ${extra.join('; ')}` : ''}`;
    })
    .join('\n');
}

/**
 * What the media plan may use, in words: the slot sources allowed, and whether AI imagery may be
 * claimed. Generation off means no slot is `generate` (the tool refuses it) and the text never
 * says a picture is AI-generated.
 */
function describeMedia(media: DraftMedia, hasTemplates: boolean): string[] {
  if (!hasTemplates) return ['- No picture: the post is text only. Never say it has an AI image.'];
  const library =
    media.libraryTotal === 0
      ? "- The brand's library is empty: a `library` slot finds nothing yet (a person can upload one)."
      : `- The brand's library holds ${media.libraryTotal} usable item(s); the \`library\` block lists ${
          media.library.length === media.libraryTotal
            ? 'them'
            : `the newest ${media.library.length}`
        }. Write each \`query\` from their tags and descriptions.`;
  if (media.generate) {
    return [
      "- Slot sources: `library` (the brand's own photos, preferred), `generate` (an AI picture, a fallback) or `none`.",
      library,
    ];
  }
  return [
    "- AI generation is OFF for this post's media: never use `generate` (it is refused). Use `library` with a `query`, or `none`.",
    '- Nothing in this post is AI-generated: never write an AI disclosure or say a picture was made with AI.',
    library,
  ];
}

export function buildDraftUserMessage(input: DraftPromptInput): string {
  const { kit, topic, platform, format } = input;
  const payload = plannedTopicPayloadSchema.safeParse(topic.payload);
  const planned = payload.success ? payload.data : plannedTopicPayloadSchema.parse({});
  const templates = templatesFor(kit, platform, format);

  const signals = input.signals.map((signal, index) => ({
    id: `s${index + 1}`,
    source: signal.source,
    observed: signal.observedAt.slice(0, 10),
    summary: signal.summary,
    url: signal.sourceUrl,
  }));
  const { rules } = kit;
  const brandRules = {
    banned_words: rules.banned_words,
    banned_claims: rules.banned_claims.map((claim) => claim.message),
    off_limits_topics: rules.off_limits_topics.map((t) => t.topic),
    never_mention: rules.never_mention,
    contact_data: rules.contact_data,
    required_disclosures: rules.required_disclosures,
  };
  const formatNote =
    platform === 'x' && topic.format === 'carousel'
      ? 'text (the topic is a carousel; on X write it as a thread)'
      : format;

  const lines = [
    input.previous
      ? `Rewrite the ${platform} post below as the person asks.`
      : `Write the ${platform} post for this topic.`,
    `Post format: ${formatNote}.`,
    '',
    '## Limits (from the platform limits file)',
    ...describeLimits(input),
    '',
    '## Templates you may use',
    describeTemplates(templates, platform),
    '',
    '## Media',
    ...describeMedia(input.media, templates.length > 0),
    ...(templates.length > 0 && input.media.library.length > 0
      ? [dataBlock('library', json(input.media.library))]
      : []),
    '',
    '## Brand',
    dataBlock('brand_name', input.brandName),
    dataBlock('brand_voice', kit.voice),
    dataBlock('brand_rules', json(brandRules)),
    dataBlock(
      'audience',
      json(
        input.audience
          ? {
              id: input.audience.id,
              description: input.audience.description,
              language: input.audience.language,
            }
          : null,
      ),
    ),
    '',
    '## Topic',
    dataBlock(
      'topic',
      json({
        title: topic.title,
        angle: planned.angle,
        why_now: planned.whyNow,
        format: topic.format,
        day: topic.plannedFor,
      }),
    ),
    '',
    '## Signals (the only source of facts)',
    dataBlock('signals', json(signals)),
  ];

  if (input.previous) {
    const { content, templateId } = input.previous;
    lines.push(
      '',
      '## Previous draft',
      dataBlock(
        'previous_draft',
        json({
          text: content.text,
          title: content.title,
          thread: content.thread,
          slides: content.slides,
          hashtags: content.hashtags,
          overlay: content.overlay,
          script: content.script,
          template_id: templateId,
          media_plan: content.mediaPlan,
        }),
      ),
      '',
      '## What the person asks you to change',
      // Written by the person reviewing the post, not by an outside source. Escaped so it
      // cannot open or close a data block.
      escapeData(input.previous.instruction),
    );
  }
  lines.push('', 'Call write_post once.');
  return lines.join('\n');
}
