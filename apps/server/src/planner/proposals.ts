import { z } from 'zod';
import type {
  Audience,
  BrandRules,
  PlannedTopicPayload,
  Platform,
  PostFormat,
  TopicFlag,
  TopicRuleViolation,
} from '@social-autopilot/core';
import { addDays, checkRules, platformSchema, postFormatSchema } from '@social-autopilot/core';
import type { ToolDefinition } from '@social-autopilot/llm';

/**
 * The `propose_topics` tool: its JSON schema for the model, the zod schema its output is
 * validated with, and the review that turns validated proposals into topics to store.
 */

export const PROPOSE_TOPICS_TOOL = 'propose_topics';
export const MIN_TOPICS = 5;
export const MAX_TOPICS = 9;

export const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

export function proposeTopicsTool(audienceIds: readonly string[]): ToolDefinition {
  return {
    name: PROPOSE_TOPICS_TOOL,
    description: `Propose ${MIN_TOPICS} to ${MAX_TOPICS} topics for the week, each based on the signals it cites.`,
    inputSchema: {
      type: 'object',
      properties: {
        topics: {
          type: 'array',
          minItems: MIN_TOPICS,
          maxItems: MAX_TOPICS,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'What the post is about, in a few words.' },
              angle: {
                type: 'string',
                description: 'The one idea and how the post gets it across.',
              },
              format: { type: 'string', enum: postFormatSchema.options },
              audience: { type: 'string', enum: [...audienceIds] },
              platforms: {
                type: 'array',
                minItems: 1,
                items: { type: 'string', enum: platformSchema.options },
              },
              day: { type: 'string', enum: [...WEEKDAYS] },
              signal_ids: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Ids of the signals the topic is based on, exactly as given (s1, s2…).',
              },
              evergreen: {
                type: 'boolean',
                description: 'True only for a topic based on no signal that is useful any week.',
              },
              why_now: { type: 'string', description: 'Why this topic belongs in this week.' },
            },
            required: [
              'title',
              'angle',
              'format',
              'audience',
              'platforms',
              'day',
              'signal_ids',
              'evergreen',
              'why_now',
            ],
          },
        },
      },
      required: ['topics'],
    },
  };
}

export function proposeTopicsSchema(audienceIds: readonly string[]) {
  const proposal = z.object({
    title: z.string().trim().min(1).max(200),
    angle: z.string().trim().min(1).max(1000),
    format: postFormatSchema,
    audience: z
      .string()
      .refine((id) => audienceIds.includes(id), `must be one of: ${audienceIds.join(', ')}`),
    platforms: z.array(platformSchema).min(1),
    day: z.enum(WEEKDAYS),
    signal_ids: z.array(z.string()).default([]),
    evergreen: z.boolean().default(false),
    why_now: z.string().trim().min(1).max(600),
  });
  return z.object({ topics: z.array(proposal).min(MIN_TOPICS).max(MAX_TOPICS) });
}
export type ProposeTopicsOutput = z.output<ReturnType<typeof proposeTopicsSchema>>;
export type Proposal = ProposeTopicsOutput['topics'][number];

export interface ReviewedTopic {
  title: string;
  format: PostFormat;
  audience: string;
  plannedFor: string;
  signalIds: string[];
  payload: PlannedTopicPayload;
}

export interface ReviewContext {
  weekStart: string;
  /** Short id given to the model → signal id. */
  refs: ReadonlyMap<string, string>;
  audiences: readonly Audience[];
  rules: BrandRules;
  planRunId: string | null;
  promptVersion: string;
}

/**
 * Checks each proposal against what the model was given:
 * - cited ids it was not given are dropped and the topic is flagged;
 * - a topic left with no signal is rejected, unless the model marked it evergreen (then flagged);
 * - platforms its audience is not on are dropped and flagged;
 * - the brand rules run on the title and the angle; violations are attached, never hidden.
 */
export function reviewProposals(
  proposals: readonly Proposal[],
  context: ReviewContext,
): { accepted: ReviewedTopic[]; rejected: { title: string; reason: string }[] } {
  const accepted: ReviewedTopic[] = [];
  const rejected: { title: string; reason: string }[] = [];

  for (const proposal of proposals) {
    const flags: TopicFlag[] = [];
    const cited = [...new Set(proposal.signal_ids.map((id) => id.trim()))];
    const unknown = cited.filter((ref) => !context.refs.has(ref));
    const signalIds = cited
      .map((ref) => context.refs.get(ref))
      .filter((id): id is string => id !== undefined);

    if (unknown.length > 0) {
      flags.push({
        code: 'unknown_signal_ids',
        message: `Cited signal ids that were not given, dropped: ${unknown.join(', ')}`,
      });
    }
    if (signalIds.length === 0) {
      if (!proposal.evergreen) {
        rejected.push({
          title: proposal.title,
          reason:
            unknown.length > 0
              ? `cites only unknown signal ids (${unknown.join(', ')}) and is not evergreen`
              : 'cites no signal and is not marked evergreen',
        });
        continue;
      }
      flags.push({ code: 'evergreen', message: 'Based on no signal: marked evergreen.' });
    }

    const audience = context.audiences.find((a) => a.id === proposal.audience);
    let platforms: Platform[] = [...new Set(proposal.platforms)];
    if (audience) {
      const off = platforms.filter((p) => !audience.platforms.includes(p));
      if (off.length > 0) {
        platforms = platforms.filter((p) => audience.platforms.includes(p));
        if (platforms.length === 0) platforms = [...audience.platforms];
        flags.push({
          code: 'platform_not_for_audience',
          message: `Dropped platforms the audience "${audience.id}" is not on: ${off.join(', ')}`,
        });
      }
    }

    const ruleViolations: TopicRuleViolation[] = topicViolations(
      proposal.title,
      proposal.angle,
      context.rules,
    );
    if (ruleViolations.length > 0) {
      flags.push({
        code: 'rule_violations',
        message: `Breaks ${ruleViolations.length} brand rule(s): ${[
          ...new Set(ruleViolations.map((v) => v.message)),
        ].join('; ')}`,
      });
    }

    accepted.push({
      title: proposal.title,
      format: proposal.format,
      audience: proposal.audience,
      plannedFor: addDays(context.weekStart, WEEKDAYS.indexOf(proposal.day)),
      signalIds,
      payload: {
        angle: proposal.angle,
        platforms,
        whyNow: proposal.why_now,
        evergreen: proposal.evergreen && signalIds.length === 0,
        flags,
        ruleViolations,
        planRunId: context.planRunId,
        promptVersion: context.promptVersion,
      },
    });
  }
  return { accepted, rejected };
}

/** The brand rules run on a topic's title and angle (also after a person edits them). */
export function topicViolations(
  title: string,
  angle: string,
  rules: BrandRules,
): TopicRuleViolation[] {
  const check = (field: 'title' | 'angle', text: string) =>
    checkRules(text, rules).map((v) => ({
      field,
      kind: v.kind,
      rule: v.rule,
      message: v.message,
      ...(v.match !== undefined ? { match: v.match } : {}),
    }));
  return [...check('title', title), ...check('angle', angle)];
}
