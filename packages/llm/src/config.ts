// Step routing: which provider and model serves each step. API keys are never in this config:
// each step names the environment variable that holds its key (`apiKeyEnv`), and createModels
// reads it from the environment it is given.

import { z } from 'zod';
import type { Budget } from './budget.js';
import { ModelConfigError, NotImplementedError } from './errors.js';
import type { Clock, RetryPolicy } from './metered.js';
import { type PriceEntry, type PriceTable, mergePrices, priceKey } from './pricing.js';
import { createAnthropicTextModel } from './providers/anthropic.js';
import type { AdapterOptions } from './providers/common.js';
import { createGoogleImageModel, createGoogleTextModel } from './providers/google.js';
import { createOpenAICompatibleTextModel } from './providers/openaiCompatible.js';
import {
  type FetchLike,
  type ImageModel,
  type ModelStep,
  PROVIDERS,
  type SpeechModel,
  type TextModel,
} from './types.js';

const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'must be an environment variable name, e.g. ANTHROPIC_API_KEY');

const stepModelSchema = z
  .strictObject({
    provider: z.enum(PROVIDERS),
    model: z.string().trim().min(1),
    baseURL: z.url().optional(),
    /** Name of the environment variable holding the key; required except for keyless servers. */
    apiKeyEnv: envName.optional(),
    /** openai-compatible only: which field carries the output limit. */
    maxTokensField: z.enum(['max_completion_tokens', 'max_tokens']).optional(),
  })
  .refine((s) => s.provider === 'openai-compatible' || s.apiKeyEnv !== undefined, {
    message: 'apiKeyEnv is required for this provider',
    path: ['apiKeyEnv'],
  });
export type StepModelConfig = z.infer<typeof stepModelSchema>;

const isoDate = z.iso.date();
const priceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tokens'),
    inputPerMTok: z.number().nonnegative(),
    outputPerMTok: z.number().nonnegative(),
    longContext: z
      .strictObject({
        aboveInputTokens: z.number().int().positive(),
        inputPerMTok: z.number().nonnegative(),
        outputPerMTok: z.number().nonnegative(),
      })
      .optional(),
    source: z.string().min(1),
    checked: isoDate,
    note: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal('image'),
    perImage: z.strictObject({
      '1K': z.number().nonnegative().optional(),
      '2K': z.number().nonnegative().optional(),
      '4K': z.number().nonnegative().optional(),
    }),
    source: z.string().min(1),
    checked: isoDate,
    note: z.string().optional(),
  }),
]);

export const modelsConfigSchema = z.strictObject({
  steps: z.strictObject({
    plan: stepModelSchema,
    draft: stepModelSchema,
    check: stepModelSchema,
    image: stepModelSchema.optional(),
    voice: stepModelSchema.optional(),
  }),
  /** Extra or replacement prices, keyed `provider/model`. */
  prices: z
    .record(z.string().regex(/^[a-z-]+\/.+$/, 'key must be provider/model'), priceSchema)
    .optional(),
});
export type ModelsConfig = z.infer<typeof modelsConfigSchema>;

/** Keys that look like a secret placed in the config file instead of the environment. */
const SECRET_KEY = /^(api[_-]?key|apikey|key|secret|token|password|authorization)$/i;

function findSecretKeys(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => findSecretKeys(v, [...path, String(i)]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(SECRET_KEY.test(key) ? [[...path, key].join('.')] : []),
    ...findSecretKeys(v, [...path, key]),
  ]);
}

/** Validates a parsed models config (from YAML or JSON). */
export function parseModelsConfig(raw: unknown): ModelsConfig {
  const secrets = findSecretKeys(raw);
  if (secrets.length > 0) {
    throw new ModelConfigError(
      `API keys do not belong in the models config (found ${secrets.join(', ')}). ` +
        'Put the key in an environment variable and name that variable in apiKeyEnv.',
    );
  }
  const result = modelsConfigSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ModelConfigError(`Invalid models config: ${problems}`);
  }
  return result.data;
}

export interface CreateModelsDeps {
  budget: Budget;
  /** Where API keys are read from, usually process.env. */
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  clock?: Clock;
  retry?: RetryPolicy;
}

export interface Models {
  plan: TextModel;
  draft: TextModel;
  check: TextModel;
  image?: ImageModel;
  voice?: SpeechModel;
}

/** What createStepModels built: the steps it could build, and why each other step could not. */
export interface StepModels {
  models: Partial<Models>;
  /** Per configured step that could not be built, what is wrong (a missing key, no price…). */
  problems: Partial<Record<ModelStep, string[]>>;
}

/**
 * Builds one model per configured step, step by step: a step whose key variable is not set,
 * whose model has no price or whose provider lacks the capability is left out and its problem
 * reported, and the other steps are still built. A server uses this so one missing key fails
 * only the step that needs it.
 */
export function createStepModels(config: ModelsConfig, deps: CreateModelsDeps): StepModels {
  const prices = mergePrices(config.prices as PriceTable | undefined);
  const problems: Partial<Record<ModelStep, string[]>> = {};
  const problem = (step: ModelStep, message: string) => {
    (problems[step] ??= []).push(message);
  };

  const adapterOptions = (step: ModelStep, s: StepModelConfig): AdapterOptions | undefined => {
    let apiKey: string | undefined;
    if (s.apiKeyEnv !== undefined) {
      apiKey = deps.env[s.apiKeyEnv];
      if (!apiKey) {
        problem(step, `environment variable ${s.apiKeyEnv} is not set`);
        return undefined;
      }
    }
    const price: PriceEntry | undefined = prices[priceKey(s.provider, s.model)];
    const wantedKind = step === 'image' ? 'image' : 'tokens';
    if (step !== 'voice' && price?.kind !== wantedKind) {
      problem(
        step,
        `${priceKey(s.provider, s.model)} has no ${wantedKind} price, so its cost ` +
          'would be unknown; add it under prices (0 for a local model)',
      );
      return undefined;
    }
    return {
      model: s.model,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(s.baseURL !== undefined ? { baseURL: s.baseURL } : {}),
      step,
      budget: deps.budget,
      price,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.retry ? { retry: deps.retry } : {}),
    };
  };

  const text = (step: 'plan' | 'draft' | 'check'): TextModel | undefined => {
    const s = config.steps[step];
    const options = adapterOptions(step, s);
    if (!options) return undefined;
    switch (s.provider) {
      case 'anthropic':
        return createAnthropicTextModel(options);
      case 'google':
        return createGoogleTextModel(options);
      case 'openai-compatible':
        return createOpenAICompatibleTextModel({
          ...options,
          ...(s.maxTokensField ? { maxTokensField: s.maxTokensField } : {}),
        });
    }
  };

  const models: Partial<Models> = {};
  const plan = text('plan');
  if (plan) models.plan = plan;
  const draft = text('draft');
  if (draft) models.draft = draft;
  const check = text('check');
  if (check) models.check = check;

  if (config.steps.image) {
    const s = config.steps.image;
    if (s.provider !== 'google') {
      problem('image', `only the google provider has an image adapter, got ${s.provider}`);
    } else {
      const options = adapterOptions('image', s);
      if (options) models.image = createGoogleImageModel(options);
    }
  }

  if (config.steps.voice) {
    const s = config.steps.voice;
    models.voice = {
      provider: s.provider,
      model: s.model,
      generate: () => Promise.reject(new NotImplementedError(`Speech (${s.provider}/${s.model})`)),
    };
  }

  return { models, problems };
}

/**
 * Builds one model per configured step. Fails at once, before any call, when a key variable is
 * not set, a paid step's model has no price, or a step names a capability its provider lacks.
 */
export function createModels(config: ModelsConfig, deps: CreateModelsDeps): Models {
  const { models, problems } = createStepModels(config, deps);
  const lines = Object.entries(problems).flatMap(([step, list]) =>
    (list ?? []).map((message) => `${step}: ${message}`),
  );
  const { plan, draft, check } = models;
  if (lines.length > 0 || !plan || !draft || !check) {
    throw new ModelConfigError(`Cannot create models:\n  ${lines.join('\n  ')}`);
  }
  return { ...models, plan, draft, check };
}
