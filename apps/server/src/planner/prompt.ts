import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { BrandKit, Signal, Topic } from '@social-autopilot/core';
import { addDays } from '@social-autopilot/core';
import { DATA_BLOCK_RULES, dataBlock } from '@social-autopilot/llm';

/**
 * The planner's prompt. The system prompt is a versioned file (prompts/plan.v1.md); a new
 * version is a new file, so a stored plan run always names the exact prompt it used. Everything
 * that comes from outside the code (signals, the brand kit, past topics and the notes people
 * wrote on them) goes into the user message inside data blocks, never as instructions.
 */

export const PLAN_PROMPT_VERSION = 'plan.v1';

/** apps/server/prompts, from src/planner or dist/planner alike. */
const PROMPTS_DIR = resolve(import.meta.dirname, '..', '..', 'prompts');

/** Reads a versioned system prompt and fills in the data-block rules. */
export async function loadSystemPrompt(version: string = PLAN_PROMPT_VERSION): Promise<string> {
  if (!/^[a-z]+\.v\d+$/.test(version)) throw new Error(`invalid prompt version ${version}`);
  const text = await readFile(resolve(PROMPTS_DIR, `${version}.md`), 'utf8');
  if (!text.includes('{{DATA_BLOCK_RULES}}')) {
    throw new Error(`prompt ${version} has no {{DATA_BLOCK_RULES}} placeholder`);
  }
  return text.replace('{{DATA_BLOCK_RULES}}', DATA_BLOCK_RULES);
}

export interface PlanPromptInput {
  weekStart: string;
  brandName: string;
  kit: BrandKit;
  /** The last weeks' topics and this week's decided ones. */
  history: readonly Topic[];
  signals: readonly Signal[];
}

export interface PlanPrompt {
  user: string;
  /** Short id given to the model (`s1`) → signal id. */
  refs: Map<string, string>;
}

const day = (iso: string) => iso.slice(0, 10);

export function buildPlanUserMessage(input: PlanPromptInput): PlanPrompt {
  const refs = new Map<string, string>();
  const signals = input.signals.map((signal, index) => {
    const ref = `s${index + 1}`;
    refs.set(ref, signal.id);
    return {
      id: ref,
      source: signal.source,
      kind: typeof signal.payload.kind === 'string' ? signal.payload.kind : null,
      observed: day(signal.observedAt),
      summary: signal.summary,
      url: signal.sourceUrl,
    };
  });

  const history = input.history.map((topic) => ({
    week: topic.weekStart,
    day: topic.plannedFor,
    title: topic.title,
    format: topic.format,
    decision: topic.status,
    note: topic.decisionNote,
  }));

  const { rules } = input.kit;
  const brandRules = {
    banned_words: rules.banned_words,
    banned_claims: rules.banned_claims.map((claim) => claim.message),
    off_limits_topics: rules.off_limits_topics.map((t) => t.topic),
    never_mention: rules.never_mention,
    contact_data: rules.contact_data,
    required_disclosures: rules.required_disclosures,
  };
  const audiences = input.kit.audiences.map((a) => ({
    id: a.id,
    description: a.description,
    platforms: a.platforms,
    language: a.language,
  }));

  const json = (value: unknown) => JSON.stringify(value, null, 2);
  const user = [
    `Plan the week from Monday ${input.weekStart} to Sunday ${addDays(input.weekStart, 6)}.`,
    `There are ${signals.length} signals and ${history.length} past topics.`,
    '',
    '## Brand',
    dataBlock('brand_name', input.brandName),
    dataBlock('brand_voice', input.kit.voice),
    dataBlock('brand_rules', json(brandRules)),
    dataBlock('audiences', json(audiences)),
    '',
    '## Past topics',
    dataBlock('past_topics', json(history)),
    '',
    '## Signals',
    dataBlock('signals', json(signals)),
    '',
    'Call propose_topics once with 5 to 9 topics for this week.',
  ].join('\n');

  return { user, refs };
}
