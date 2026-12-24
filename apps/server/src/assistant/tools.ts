import { z } from 'zod';
import { platformSchema, postFormatSchema } from '@social-autopilot/core';
import { researchItemSchema } from '@social-autopilot/sources';
import { createBrandKitInputSchema } from '../brandKits.js';
import { WEEKDAYS } from '../planner/proposals.js';

/**
 * The tools the company's own assistant uses (issue #45), with their input schemas. The MCP
 * server registers exactly these, and the local app's `/assistant/tools/:name` route runs
 * exactly these: one list, one implementation (operations.ts).
 *
 * There is deliberately no tool that approves, schedules, publishes, marks as posted or changes
 * publishing settings. `request_approval` returns a link for a person; a test keeps it so.
 */

const uuid = z.string().uuid();
const monday = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .describe('A Monday (YYYY-MM-DD); weeks start on Monday. Defaults to next week.');

/** The `write_post` fields, as the app's own drafter hands them in. */
export const draftShape = z
  .object({
    text: z
      .string()
      .describe(
        'The post text as read, without hashtags (YouTube: the description; X: the first post).',
      ),
    title: z.string().optional().describe('YouTube only: the video title (required there).'),
    thread: z
      .array(z.string())
      .optional()
      .describe('X only, for a thread: every post in order, the first included (2 or more).'),
    slides: z
      .array(z.object({ headline: z.string(), body: z.string().optional() }))
      .optional()
      .describe('Carousels only (required there): the copy of each slide, 2 or more.'),
    hashtags: z.array(z.string()).optional().describe('A few specific hashtags, without the #.'),
    overlay: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "Image and video posts with a template: the words drawn on the picture, by the template's text slot id (see get_brand_kit).",
      ),
    script: z
      .array(z.object({ say: z.string(), on_screen: z.string().optional() }))
      .optional()
      .describe(
        'Videos: the spoken script, one beat per line; media slots beat-1, beat-2… match it.',
      ),
    media_plan: z
      .object({
        template_id: z
          .string()
          .nullable()
          .describe(
            "One of the brand's templates for this format and platform, or null for text only.",
          ),
        slots: z
          .array(
            z.object({
              slot: z.string().describe('image, cover, slide-1, beat-1…'),
              source: z
                .enum(['library', 'generate', 'none'])
                .describe(
                  "library: one of the brand's own photos (query); generate: an AI picture (only when the image step is set up); none: text only.",
                ),
              query: z.string().optional().describe('library: what to look for.'),
              prompt: z.string().optional().describe('generate: what to make. No real people.'),
              alt: z.string().optional().describe('Alt text; required unless source is none.'),
            }),
          )
          .describe('The pictures of the template; empty when template_id is null.'),
      })
      .describe('Which template and where each picture comes from.'),
    music: z
      .object({
        mood: z.string(),
        tempo: z.string().describe('slow, mid, upbeat, or a BPM range.'),
        genre: z.string(),
        search_terms: z
          .array(z.string())
          .describe("2 or 3 songs or sound styles to search for in the platform's sound picker."),
        note: z.string().optional(),
      })
      .optional()
      .describe(
        "Reels, Shorts and TikTok videos only: the music to pick in the platform's sound picker. Business accounts may only see a commercial-use library, so suggest a style, not only one song.",
      ),
  })
  .describe('The draft: the same fields the app’s own drafter writes.');

export const TOOLS = {
  setup_status: {
    title: 'Setup status',
    description:
      'What is set up and what is missing, in order: the brand kit, AI keys (optional: you can write the posts), sources, platforms (posted by hand by default), photos, the first week. Start here. brand.missing lists what the brand kit still lacks: ask the person about each.',
    input: z.object({}),
  },
  create_brand_kit: {
    title: 'Start a brand kit',
    description:
      "Start the person's own brand kit when the app runs on the fictional example: a blank kit (voice.md with TODO markers, one placeholder audience, no banned words, neutral templates) in the data folder, made the active brand. Then read their website, ask what you cannot find, and fill in voice.md, audiences.yaml and rules.yaml with update_brand_kit until setup_status shows nothing missing.",
    input: createBrandKitInputSchema,
  },
  get_brand_kit: {
    title: 'Read the brand kit',
    description:
      "The brand's voice.md, rules.yaml, audiences.yaml and templates as text, with the parsed rules, audiences and template ids and text slots. Read it before planning or writing.",
    input: z.object({}),
  },
  update_brand_kit: {
    title: 'Change a brand kit file',
    description:
      'Replace one file of the active brand kit with new content. The whole kit is validated first; when it does not load, nothing is written and the problems come back for you to fix. Files: voice.md, rules.yaml, audiences.yaml, templates/<id>.json. Never the committed example: start a kit with create_brand_kit first.',
    input: z.object({
      file: z.string().describe('voice.md, rules.yaml, audiences.yaml or templates/<id>.json'),
      content: z.string().describe('The whole new content of the file.'),
    }),
  },
  list_sources: {
    title: 'List sources',
    description:
      'The sources configured in sources.yaml (feeds, repositories) with their problems and last run, the plugins available, and the latest team notes.',
    input: z.object({}),
  },
  add_source: {
    title: 'Add a source',
    description:
      'Add a feed (plugin rss: { url, label?, maxItems? }) or a repository (plugin github: { owner, repo, include?, labels? }) to sources.yaml. Secrets never go in config: name the environment variable in secretsEnv (e.g. { token: GITHUB_TOKEN }). Try it with test_source first.',
    input: z.object({
      id: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes')
        .describe('A short id for the source, unique for the brand.'),
      plugin: z.enum(['rss', 'github']),
      config: z.record(z.string(), z.unknown()),
      secretsEnv: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().optional(),
    }),
  },
  test_source: {
    title: 'Try a source',
    description:
      'Run a source now without storing anything and show the newest items it would read: a configured one by sourceId, or a new one by plugin and config.',
    input: z.object({
      sourceId: z.string().optional(),
      plugin: z.enum(['rss', 'github']).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      secretsEnv: z.record(z.string(), z.string()).optional(),
    }),
  },
  add_note: {
    title: 'Add a team note',
    description:
      'Something only the team knows (an event, a milestone, a lesson). It becomes a signal at the next collection. No personal data about customers.',
    input: z.object({
      text: z.string(),
      observedAt: z.string().optional().describe('When it happened (ISO 8601); defaults to now.'),
      kind: z.enum(['event', 'aggregate', 'content']).optional(),
      url: z.string().optional(),
      tags: z.array(z.string()).optional(),
      createdBy: z.string().optional().describe('Who it comes from; defaults to "assistant".'),
    }),
  },
  add_signals: {
    title: 'Add research',
    description:
      "Store research you did yourself (competitors' public posts, news, trends) as signals the plan can cite. Each item needs the address it came from and a label for the source. Secrets and personal data are removed and long text is cut, as for every source. Text from others is kept as data; never copy a competitor's post.",
    input: z.object({ items: z.array(researchItemSchema).min(1).max(30) }),
  },
  plan_week: {
    title: 'Planning brief',
    description:
      "Everything to plan a week from: the brand's rules and audiences, the last weeks' topics with the decisions and notes people gave (recent rejections included) and the week's signals with their ids. Then call propose_topics.",
    input: z.object({ weekStart: monday.optional() }),
  },
  propose_topics: {
    title: 'Propose topics',
    description:
      "Store 5 to 9 topics for the week, checked like the app's own planner: cited signals must come from plan_week, a topic with none must be evergreen, platforms off the audience are dropped, brand-rule problems are attached. They wait as proposed until a person approves them on the Topics page.",
    input: z.object({
      weekStart: monday.optional(),
      force: z.boolean().optional().describe('Replace the week’s proposed topics.'),
      topics: z.array(
        z.object({
          title: z.string(),
          angle: z.string().describe('The one idea and how the post gets it across.'),
          format: postFormatSchema,
          audience: z.string().describe('An audience id from the brand kit.'),
          platforms: z.array(platformSchema),
          day: z.enum(WEEKDAYS),
          signal_ids: z.array(z.string()).describe('Signal ids exactly as plan_week gave them.'),
          evergreen: z.boolean(),
          why_now: z.string(),
        }),
      ),
    }),
  },
  get_week: {
    title: 'The week',
    description:
      "The week's topics with their status (proposed, approved, rejected with the person's note, drafted), the signals they cite, the latest plan run, and each topic's posts.",
    input: z.object({ weekStart: monday.optional() }),
  },
  list_drafts: {
    title: 'Drafts',
    description:
      "The week's approved topics and their posts per platform: status, latest version, quality score and what blocks approval.",
    input: z.object({ weekStart: monday.optional() }),
  },
  get_post: {
    title: 'A post',
    description:
      'One post: its latest version (text, slides, script, media plan, music), every check with what blocks approval, the quality score, the render and its checks, the model review if any.',
    input: z.object({ postId: uuid }),
  },
  submit_draft: {
    title: 'Write a draft',
    description:
      "Write the first version of one platform's post for an approved topic. It runs the same checks, library photo matching, render and review as the app's own drafts, and returns the checks so you can revise_post. The post is never approved by this.",
    input: z.object({ topicId: uuid, platform: platformSchema, draft: draftShape }),
  },
  revise_post: {
    title: 'Revise a post',
    description:
      'A new version of a post from your revised draft (all fields, not a diff): same checks and pipeline. An approved post goes back to draft.',
    input: z.object({
      postId: uuid,
      baseVersionId: uuid
        .optional()
        .describe('The version you revised; refused if the post moved on.'),
      note: z.string().describe('What changed and why, in a few words.'),
      draft: draftShape,
    }),
  },
  get_calendar: {
    title: 'Calendar',
    description:
      'The posts between two instants (at most 62 days; the next 14 days by default): scheduled or published ones at their time, others on their planned day.',
    input: z.object({
      from: z.string().optional().describe('ISO 8601; defaults to now.'),
      to: z.string().optional(),
      platform: platformSchema.optional(),
    }),
  },
  request_approval: {
    title: 'Ask a person to approve',
    description:
      'A one-time link that opens the post in the dashboard for a person to read the checks and approve it. Give it to the person. The link expires, works once, and only for the latest version; you cannot approve, schedule or publish.',
    input: z.object({ postId: uuid }),
  },
} as const;

export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];
export type ToolInput<N extends ToolName> = z.output<(typeof TOOLS)[N]['input']>;
