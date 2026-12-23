import type { Kysely } from 'kysely';
import type { BrandKit, PlanRun, PlanRunAttempt, Signal, Topic } from '@social-autopilot/core';
import { addDays, weekBounds, weekStartSchema } from '@social-autopilot/core';
import type { Message, TextModel, ToolCall } from '@social-autopilot/llm';
import {
  AuthError,
  BudgetRefusedError,
  ModelConfigError,
  QuotaError,
  UnpricedModelError,
} from '@social-autopilot/llm';
import type { Database } from '../db/types.js';
import {
  StoreError,
  finishPlanRun,
  hasProposedTopics,
  listSignalsObserved,
  listTopicsForWeeks,
  startPlanRun,
  storePlannedTopics,
} from '../store/index.js';
import { PLAN_PROMPT_VERSION, buildPlanUserMessage, loadSystemPrompt } from './prompt.js';
import {
  PROPOSE_TOPICS_TOOL,
  proposeTopicsSchema,
  proposeTopicsTool,
  reviewProposals,
} from './proposals.js';

/**
 * The weekly planner (issue #7, docs/design.md §1 step 2): reads the brand kit, the topics of
 * the last four weeks and the week's signals, asks the `plan` model for 5–9 topics through the
 * `propose_topics` tool, reviews them and stores them as `proposed`. A person then keeps, edits
 * or drops each one; nothing is drafted before that.
 *
 * Every run is recorded in plan_runs. A budget refusal is recorded as `refused` with its reason
 * and makes no call. A model error or unusable tool output is recorded and retried once; a
 * second failure is recorded as `failed`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Signals from two weeks before the planned week to its end are offered to the model. */
const SIGNAL_LOOKBACK_DAYS = 14;
const MAX_SIGNALS = 80;
const HISTORY_WEEKS = 4;
const MAX_ATTEMPTS = 2;
const MAX_OUTPUT_TOKENS = 4096;
const DEADLINE_MS = 180_000;

export interface PlannerDeps {
  db: Kysely<Database>;
  brand: { id: string; name: string };
  kit: BrandKit;
  /** The `plan` step's model; throws a ModelConfigError when the step has none. */
  model: () => TextModel;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface PlanRequest {
  weekStart: string;
  force: boolean;
  trigger: PlanRun['trigger'];
}

export interface PlanResult {
  run: PlanRun;
  topics: Topic[];
}

/** The tool output could not be used; carries the call so the retry can say what was wrong. */
class PlanOutputError extends Error {
  constructor(
    message: string,
    readonly call?: ToolCall,
  ) {
    super(message);
    this.name = 'PlanOutputError';
  }
}

/** Errors a second attempt cannot fix. */
const isPermanent = (error: unknown) =>
  error instanceof ModelConfigError ||
  error instanceof UnpricedModelError ||
  error instanceof AuthError ||
  error instanceof QuotaError;

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/**
 * What a plan of the week is based on: the signals from two weeks before it to its end, and the
 * topics of the last four weeks with the decisions and notes people gave (this week's proposed
 * ones left out, as they are being replaced). The planner and the assistant's brief read the same.
 */
export async function planningInputs(
  db: Kysely<Database>,
  brandId: string,
  weekStart: string,
): Promise<{ signals: Signal[]; history: Topic[] }> {
  const { start } = weekBounds(weekStart);
  const signals = await listSignalsObserved(db, brandId, {
    start: new Date(start.getTime() - SIGNAL_LOOKBACK_DAYS * DAY_MS),
    end: new Date(start.getTime() + 7 * DAY_MS),
    limit: MAX_SIGNALS,
  });
  const history = (
    await listTopicsForWeeks(db, brandId, addDays(weekStart, -7 * HISTORY_WEEKS), weekStart)
  ).filter((topic) => topic.weekStart !== weekStart || topic.status !== 'proposed');
  return { signals, history };
}

export async function runPlanner(deps: PlannerDeps, request: PlanRequest): Promise<PlanResult> {
  const { db, brand, kit } = deps;
  const now = deps.now ?? (() => new Date());
  const weekStart = weekStartSchema.parse(request.weekStart);

  // Checked before spending anything; storePlannedTopics checks again under a lock.
  if (!request.force && (await hasProposedTopics(db, brand.id, weekStart))) {
    throw new StoreError(
      'conflict',
      `week ${weekStart} already has proposed topics; run again with force to replace them`,
    );
  }

  let model: TextModel | null = null;
  let modelProblem: string | null = null;
  try {
    model = deps.model();
  } catch (error) {
    modelProblem = describe(error);
  }

  const run = await startPlanRun(db, {
    brandId: brand.id,
    weekStart,
    trigger: request.trigger,
    force: request.force,
    promptVersion: PLAN_PROMPT_VERSION,
    model: model ? `${model.provider}/${model.model}` : null,
  });
  const attempts: PlanRunAttempt[] = [];
  const finish = async (
    outcome: Omit<Parameters<typeof finishPlanRun>[2], 'attempts'>,
    topics: Topic[] = [],
  ): Promise<PlanResult> => {
    const finished = await finishPlanRun(db, run.id, { ...outcome, attempts });
    deps.log?.(
      `plan ${weekStart}: ${finished.status}` +
        (finished.reason ? ` (${finished.reason})` : `, ${finished.topicsCreated} topics`),
    );
    return { run: finished, topics };
  };

  if (!model) return finish({ status: 'failed', reason: modelProblem });

  const { signals, history } = await planningInputs(db, brand.id, weekStart);

  const system = await loadSystemPrompt(PLAN_PROMPT_VERSION);
  const { user, refs } = buildPlanUserMessage({
    weekStart,
    brandName: brand.name,
    kit,
    history,
    signals,
  });
  const audienceIds = kit.audiences.map((a) => a.id);
  const tool = proposeTopicsTool(audienceIds);
  const schema = proposeTopicsSchema(audienceIds);

  let messages: Message[] = [{ role: 'user', content: user }];
  let output: ReturnType<typeof schema.parse> | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !output; attempt++) {
    const at = now().toISOString();
    try {
      const result = await model.generate({
        system,
        messages,
        tools: [tool],
        toolChoice: { name: PROPOSE_TOPICS_TOOL },
        maxTokens: MAX_OUTPUT_TOKENS,
        deadlineMs: DEADLINE_MS,
      });
      const call = result.toolCalls?.find((c) => c.name === PROPOSE_TOPICS_TOOL);
      if (!call) {
        throw new PlanOutputError(
          `the model did not call ${PROPOSE_TOPICS_TOOL} (stop reason: ${result.stopReason})`,
        );
      }
      if (result.stopReason === 'max_tokens') {
        throw new PlanOutputError('the output was cut off at the token limit', call);
      }
      const parsed = schema.safeParse(call.input);
      if (!parsed.success) {
        const problems = parsed.error.issues
          .slice(0, 10)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        throw new PlanOutputError(`invalid ${PROPOSE_TOPICS_TOOL} input: ${problems}`, call);
      }
      output = parsed.data;
      attempts.push({ at, error: null });
    } catch (error) {
      if (error instanceof BudgetRefusedError) {
        attempts.push({ at, error: describe(error) });
        return finish({ status: 'refused', reason: `${error.reason}: ${error.message}` });
      }
      attempts.push({ at, error: describe(error) });
      if (isPermanent(error) || attempt === MAX_ATTEMPTS) {
        return finish({ status: 'failed', reason: describe(error) });
      }
      messages =
        error instanceof PlanOutputError && error.call
          ? [
              { role: 'user', content: user },
              { role: 'assistant', toolCalls: [error.call] },
              {
                role: 'tool',
                toolCallId: error.call.id,
                name: PROPOSE_TOPICS_TOOL,
                content: `Not accepted: ${error.message}. Call ${PROPOSE_TOPICS_TOOL} again with every problem fixed.`,
              },
            ]
          : [{ role: 'user', content: user }];
    }
  }
  if (!output) return finish({ status: 'failed', reason: 'no usable output' });

  const { accepted, rejected } = reviewProposals(output.topics, {
    weekStart,
    refs,
    audiences: kit.audiences,
    rules: kit.rules,
    planRunId: run.id,
    promptVersion: PLAN_PROMPT_VERSION,
  });
  if (accepted.length === 0) {
    return finish({
      status: 'failed',
      reason: `none of the ${output.topics.length} proposed topics could be kept`,
      rejectedTopics: rejected,
    });
  }

  try {
    const stored = await storePlannedTopics(db, {
      brandId: brand.id,
      weekStart,
      force: request.force,
      topics: accepted.map((topic) => ({
        brandId: brand.id,
        weekStart,
        title: topic.title,
        format: topic.format,
        audience: topic.audience,
        plannedFor: topic.plannedFor,
        signalIds: topic.signalIds,
        payload: topic.payload,
      })),
    });
    return finish(
      {
        status: 'succeeded',
        topicsCreated: stored.topics.length,
        topicsReplaced: stored.replaced,
        rejectedTopics: rejected,
      },
      stored.topics,
    );
  } catch (error) {
    return finish({ status: 'failed', reason: describe(error), rejectedTopics: rejected });
  }
}
