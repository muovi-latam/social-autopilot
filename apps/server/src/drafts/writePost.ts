import { z } from 'zod';
import type { MediaSource, Platform, PostContent, PostFormat } from '@social-autopilot/core';
import { mediaSourceSchema, musicSuggestionSchema } from '@social-autopilot/core';
import type { ToolDefinition } from '@social-autopilot/llm';

/**
 * The `write_post` tool: its JSON schema for the model, the zod schema its output is validated
 * with, and how a validated output becomes a version's content.
 */

export const WRITE_POST_TOOL = 'write_post';

/**
 * What the configured media steps can make (models.yaml): `false` when the step is off
 * (`provider: none`), missing, or unusable (no key, no price). The drafter is told, and the
 * `generate` slot source is offered only when the step can make that kind of media.
 */
export interface MediaGeneration {
  image: boolean;
  video: boolean;
}

/**
 * Whether a slot of a post in this format can be generated. A video slot uses the `video` step
 * and falls back to a generated still (renders/renderer.ts), so either step will do.
 */
export const canGenerate = (format: PostFormat, generation: MediaGeneration) =>
  format === 'video' ? generation.video || generation.image : generation.image;

export interface WritePostContext {
  platform: Platform;
  format: PostFormat;
  /** Ids of the templates this draft may use; empty means a text-only post. */
  templateIds: readonly string[];
  /** What the media steps can make; decides whether `generate` is an allowed slot source. */
  generation: MediaGeneration;
}

/** The slot sources a draft in this context may use. */
export function slotSources(context: WritePostContext): MediaSource[] {
  return mediaSourceSchema.options.filter(
    (source) => source !== 'generate' || canGenerate(context.format, context.generation),
  );
}

export function writePostTool(context: WritePostContext): ToolDefinition {
  const { platform, format, templateIds } = context;
  const sources = slotSources(context);
  const generates = sources.includes('generate');
  const properties: Record<string, unknown> = {
    text: {
      type: 'string',
      description:
        platform === 'youtube'
          ? 'The video description, without hashtags.'
          : platform === 'x'
            ? 'The post (or the first post of a thread), without hashtags.'
            : 'The post text as it will be read, without hashtags.',
    },
    hashtags: {
      type: 'array',
      items: { type: 'string' },
      description: 'A few specific hashtags without the #, or an empty list.',
    },
    media_plan: {
      type: 'object',
      properties: {
        template_id: {
          type: ['string', 'null'],
          ...(templateIds.length > 0 ? { enum: [...templateIds, null] } : {}),
          description:
            'One of the templates offered, or null for a text-only post (then slots is empty).',
        },
        slots: {
          type: 'array',
          description: 'The pictures of the template; empty when template_id is null.',
          items: {
            type: 'object',
            properties: {
              slot: { type: 'string', description: 'image, cover, slide-1, shot-1…' },
              source: { type: 'string', enum: sources },
              query: { type: 'string', description: 'library: what to look for.' },
              ...(generates
                ? { prompt: { type: 'string', description: 'generate: what to make.' } }
                : {}),
              alt: { type: 'string', description: 'Alt text; required unless source is none.' },
            },
            required: ['slot', 'source'],
          },
        },
      },
      required: ['template_id', 'slots'],
    },
  };
  if (templateIds.length > 0 && format !== 'carousel') {
    properties.overlay = {
      type: 'object',
      additionalProperties: { type: 'string' },
      description:
        "The words drawn on the picture, by the chosen template's text slot id (headline, hook…).",
    };
  }
  if (format === 'video') {
    properties.script = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          say: { type: 'string', description: 'One spoken sentence; burned in as captions.' },
          on_screen: { type: 'string', description: 'Up to six words shown big, or empty.' },
        },
        required: ['say'],
      },
      description: 'The spoken script, one beat per line; media slots beat-1, beat-2… match it.',
    };
    properties.music = {
      type: 'object',
      description:
        "Optional: the music a person should pick in the platform's sound picker. Never a claim that the video has music.",
      properties: {
        mood: { type: 'string' },
        tempo: { type: 'string', description: 'slow, mid, upbeat, or a BPM range.' },
        genre: { type: 'string' },
        search_terms: {
          type: 'array',
          items: { type: 'string' },
          description: '2 or 3 songs or sound styles to search for in the picker.',
        },
        note: { type: 'string' },
      },
      required: ['mood', 'tempo', 'genre', 'search_terms'],
    };
  }
  const required = ['text', 'hashtags', 'media_plan'];
  if (platform === 'youtube') {
    properties.title = { type: 'string', description: 'The video title.' };
    required.push('title');
  }
  if (platform === 'x') {
    properties.thread = {
      type: 'array',
      items: { type: 'string' },
      description: 'Only for a thread: every post in order, the first one included.',
    };
  }
  if (format === 'carousel') {
    properties.slides = {
      type: 'array',
      items: {
        type: 'object',
        properties: { headline: { type: 'string' }, body: { type: 'string' } },
        required: ['headline', 'body'],
      },
    };
    required.push('slides');
  }
  return {
    name: WRITE_POST_TOOL,
    description: `Hand in the ${platform} draft.`,
    inputSchema: { type: 'object', properties, required },
  };
}

const text = z.string().trim().min(1);

export function writePostSchema(context: WritePostContext) {
  const { platform, format, templateIds } = context;
  const sources = slotSources(context);
  const slot = z
    .object({
      slot: text.max(40),
      source: mediaSourceSchema.refine(
        (source) => sources.includes(source),
        `must be one of: ${sources.join(', ')} (AI generation is off for this post's media)`,
      ),
      query: z.string().trim().min(1).max(300).nullish(),
      prompt: z.string().trim().min(1).max(1000).nullish(),
      alt: z.string().trim().min(1).max(500).nullish(),
    })
    .superRefine((s, ctx) => {
      if (s.source === 'library' && !s.query) {
        ctx.addIssue({ code: 'custom', path: ['query'], message: 'a library slot needs a query' });
      }
      if (s.source === 'generate' && !s.prompt) {
        ctx.addIssue({
          code: 'custom',
          path: ['prompt'],
          message: 'a generate slot needs a prompt',
        });
      }
      if (s.source !== 'none' && !s.alt) {
        ctx.addIssue({
          code: 'custom',
          path: ['alt'],
          message: 'a slot with a picture needs alt text',
        });
      }
    });
  return z
    .object({
      text: text.max(20_000),
      title: platform === 'youtube' ? text.max(1000) : z.unknown().optional(),
      thread: platform === 'x' ? z.array(text.max(5000)).max(30).nullish() : z.unknown().optional(),
      slides:
        format === 'carousel'
          ? z
              .array(
                z.object({
                  headline: text.max(300),
                  body: z.string().trim().max(2000).default(''),
                }),
              )
              .min(2, 'a carousel needs at least 2 slides')
              .max(50)
          : z.unknown().optional(),
      hashtags: z.array(z.string()).max(60).default([]),
      overlay: z.record(z.string().trim().min(1).max(40), z.string().trim().max(300)).nullish(),
      script:
        format === 'video'
          ? z
              .array(
                z.object({
                  say: text.max(500),
                  on_screen: z.string().trim().max(80).nullish(),
                }),
              )
              .max(20)
              .nullish()
          : z.unknown().optional(),
      music:
        format === 'video'
          ? z
              .object({
                mood: musicSuggestionSchema.shape.mood,
                tempo: musicSuggestionSchema.shape.tempo,
                genre: musicSuggestionSchema.shape.genre,
                search_terms: musicSuggestionSchema.shape.searchTerms,
                note: musicSuggestionSchema.shape.note.nullish(),
              })
              .nullish()
          : z.null({ error: 'music is only for video posts (Reels, Shorts, TikTok)' }).optional(),
      media_plan: z.object({
        template_id: z
          .string()
          .nullable()
          .refine(
            (id) => id === null || templateIds.includes(id),
            `must be one of: ${templateIds.join(', ') || '(none: use null)'}`,
          ),
        slots: z.array(slot).max(50).default([]),
      }),
    })
    .superRefine((output, ctx) => {
      if (format !== 'text' && templateIds.length > 0 && output.media_plan.template_id === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['media_plan', 'template_id'],
          message: `a ${format} post needs one of: ${templateIds.join(', ')}`,
        });
      }
      const thread = output.thread;
      if (Array.isArray(thread) && thread.length === 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['thread'],
          message: 'a thread has at least 2 posts; leave it out for a single post',
        });
      }
    });
}
export type WritePostOutput = z.output<ReturnType<typeof writePostSchema>>;

/** `tag`, `#tag` and `# tag` all become `#tag`; duplicates and empty tags are dropped. */
export function normaliseHashtags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw
      .trim()
      .replace(/^#+\s*/u, '')
      .replace(/\s+/gu, '');
    if (!tag) continue;
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${tag}`);
  }
  return out;
}

/** Appends the hashtags not already in `text` on their own last line. */
function withHashtags(text: string, hashtags: readonly string[]): string {
  const lower = text.toLocaleLowerCase();
  const missing = hashtags.filter((tag) => !lower.includes(tag.toLocaleLowerCase()));
  return missing.length > 0 ? `${text.trimEnd()}\n\n${missing.join(' ')}` : text.trim();
}

export const THREAD_SEPARATOR = '\n\n---\n\n';

/** A validated output as a version's content: the text as posted, and its parts. */
export function toContent(output: WritePostOutput, context: WritePostContext): PostContent {
  const hashtags = normaliseHashtags(output.hashtags);
  const content: PostContent = {
    text: output.text,
    media: [],
    hashtags,
    mediaPlan: {
      templateId: output.media_plan.template_id,
      // Without a template nothing is rendered: slots would be pictures that never exist (a
      // "text only" post listing slides of AI pictures). A text-only plan has no slots.
      slots: (output.media_plan.template_id === null ? [] : output.media_plan.slots).map((s) => ({
        slot: s.slot,
        source: s.source,
        query: s.source === 'library' ? (s.query ?? null) : null,
        prompt: s.source === 'generate' ? (s.prompt ?? null) : null,
        alt: s.alt ?? null,
      })),
    },
  };
  const overlay = Object.fromEntries(
    Object.entries(output.overlay ?? {}).filter(([, value]) => value.trim() !== ''),
  );
  if (context.format !== 'carousel' && Object.keys(overlay).length > 0) content.overlay = overlay;
  if (context.format === 'video' && Array.isArray(output.script) && output.script.length > 0) {
    content.script = (output.script as { say: string; on_screen?: string | null }[]).map((b) => ({
      say: b.say,
      onScreen: b.on_screen?.trim() ? b.on_screen.trim() : null,
    }));
  }
  const music = context.format === 'video' ? output.music : null;
  if (music && typeof music === 'object') {
    content.music = {
      mood: music.mood,
      tempo: music.tempo,
      genre: music.genre,
      searchTerms: music.search_terms,
      ...(music.note ? { note: music.note } : {}),
    };
  }
  if (context.platform === 'youtube' && typeof output.title === 'string') {
    content.title = output.title;
  }
  if (context.format === 'carousel' && Array.isArray(output.slides)) {
    content.slides = output.slides as { headline: string; body: string }[];
  }
  const thread =
    context.platform === 'x' && Array.isArray(output.thread) && output.thread.length > 1
      ? (output.thread as string[])
      : null;
  if (thread) {
    const parts = [...thread];
    const last = parts.length - 1;
    parts[last] = withHashtags(parts[last] ?? '', hashtags);
    content.thread = parts;
    content.text = parts.join(THREAD_SEPARATOR);
  } else {
    content.text = withHashtags(output.text, hashtags);
  }
  return content;
}
