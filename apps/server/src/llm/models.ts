import type {
  Budget,
  ImageModel,
  ModelStep,
  Models,
  SpeechModel,
  TextModel,
  VideoModel,
} from '@social-autopilot/llm';
import { createStepModels, generatesMedia, ModelConfigError } from '@social-autopilot/llm';
import type { MediaGeneration } from '../drafts/writePost.js';
import { loadModelsConfig } from '@social-autopilot/llm/node';
import type { Config } from '../config.js';
import { resolveWithExample } from '../config.js';

/**
 * The models each step uses, or why a step has none. A missing key, an unpriced model or an
 * unreadable config fails the steps it concerns, never the whole server: `textModel` throws a
 * ModelConfigError naming the problem when the step is called.
 */
export interface StepModelSet {
  models: Partial<Models>;
  problems: Partial<Record<ModelStep, string[]>>;
  /** Where the config came from, for the startup log. */
  source: string | null;
}

const ALL_STEPS: ModelStep[] = ['plan', 'draft', 'check', 'image', 'video', 'voice'];

export async function loadStepModels(
  config: Pick<Config, 'MODELS_CONFIG' | 'NODE_ENV'>,
  deps: { budget: Budget; env: Record<string, string | undefined>; warn: (m: string) => void },
): Promise<StepModelSet> {
  const file = resolveWithExample(
    config,
    config.MODELS_CONFIG,
    'models.example.yaml',
    'MODELS_CONFIG',
  );
  const everyStep = (message: string): StepModelSet => ({
    models: {},
    problems: Object.fromEntries(ALL_STEPS.map((step) => [step, [message]])),
    source: file?.path ?? null,
  });
  if (!file) {
    const message = `models config ${config.MODELS_CONFIG} not found (copy models.example.yaml)`;
    deps.warn(message);
    return everyStep(message);
  }
  if (file.warning) deps.warn(file.warning);
  try {
    const parsed = await loadModelsConfig(file.path);
    const built = createStepModels(parsed, { budget: deps.budget, env: deps.env });
    for (const [step, list] of Object.entries(built.problems)) {
      for (const message of list ?? []) deps.warn(`models: step ${step} unavailable: ${message}`);
    }
    return { ...built, source: file.path };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.warn(message);
    return everyStep(message);
  }
}

/** The text model for a step, or a ModelConfigError that says why it is not available. */
export function textModel(set: StepModelSet, step: 'plan' | 'draft' | 'check'): TextModel {
  const model = set.models[step];
  if (model) return model;
  const why = set.problems[step]?.join('; ') ?? 'not configured';
  throw new ModelConfigError(`The ${step} step has no model: ${why}`);
}

/**
 * A media step's model, or why it has none. A step that is not in the config at all has no
 * model and no problem: generation is simply not set up for it.
 */
export function mediaModel(
  set: StepModelSet,
  step: 'image',
): { model: ImageModel | null; problem: string | null };
export function mediaModel(
  set: StepModelSet,
  step: 'video',
): { model: VideoModel | null; problem: string | null };
export function mediaModel(
  set: StepModelSet,
  step: 'voice',
): { model: SpeechModel | null; problem: string | null };
export function mediaModel(
  set: StepModelSet,
  step: 'image' | 'video' | 'voice',
): { model: ImageModel | VideoModel | SpeechModel | null; problem: string | null } {
  const model = set.models[step];
  if (model) return { model, problem: null };
  const problems = set.problems[step];
  return {
    model: null,
    problem: problems?.length ? problems.join('; ') : `the ${step} step is not configured`,
  };
}

/**
 * What the `image` and `video` steps can make: a step that is off (`provider: none`), missing or
 * unusable (no key, no price) generates nothing, and the drafter must not plan on it.
 */
export function mediaGeneration(set: StepModelSet): MediaGeneration {
  return { image: generatesMedia(set.models.image), video: generatesMedia(set.models.video) };
}
