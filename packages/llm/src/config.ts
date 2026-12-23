// Step routing: which provider and model serves each step. API keys are never in this config:
// each step names the environment variable that holds its key (`apiKeyEnv`), or, for the generic
// HTTP adapter, writes secret header values as `{ env: NAME }`; createModels reads them from the
// environment it is given.

import { z } from 'zod';
import type { Budget } from './budget.js';
import { ModelConfigError } from './errors.js';
import type { Clock, RetryPolicy } from './metered.js';
import { parsePath } from './media/path.js';
import { createNoImageModel, createNoSpeechModel, createNoVideoModel } from './media/none.js';
import { envRefs, isEnvRef, malformedPlaceholders, placeholders } from './media/template.js';
import { type PriceEntry, type PriceTable, mergePrices, priceKey } from './pricing.js';
import type { AggregatorOptions } from './providers/aggregator.js';
import { createAnthropicTextModel } from './providers/anthropic.js';
import type { AdapterOptions } from './providers/common.js';
import { createElevenLabsSpeechModel } from './providers/elevenlabs.js';
import { createFalImageModel, createFalVideoModel } from './providers/fal.js';
import {
  createHttpImageModel,
  createHttpSpeechModel,
  createHttpVideoModel,
  type HttpAdapterConfig,
} from './providers/genericHttp.js';
import { createGoogleImageModel, createGoogleTextModel } from './providers/google.js';
import { createGoogleSpeechModel, createGoogleVideoModel } from './providers/googleMedia.js';
import { createOpenAICompatibleTextModel } from './providers/openaiCompatible.js';
import { createOpenAIImageModel, OPENAI_IMAGE_QUALITIES } from './providers/openaiImages.js';
import { createReplicateImageModel, createReplicateVideoModel } from './providers/replicate.js';
import { createRunwayVideoModel } from './providers/runway.js';
import {
  type FetchLike,
  type ImageModel,
  type ModelStep,
  type Provider,
  type SpeechModel,
  TEXT_PROVIDERS,
  type TextModel,
  type VideoModel,
} from './types.js';

const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'must be an environment variable name, e.g. ANTHROPIC_API_KEY');
const model = z.string().trim().min(1);
const envRef = z.strictObject({ env: envName, prefix: z.string().max(40).optional() });
const downloadHosts = z
  .array(z.string().regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i, 'a host name or *.domain'))
  .optional();
const pollIntervalMs = z.number().int().min(500).max(60_000).optional();
const resultPath = z.string().refine(
  (p) => {
    try {
      parsePath(p);
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be a dot/bracket path such as data.images[0].url' },
);

const stepModelSchema = z
  .strictObject({
    provider: z.enum(TEXT_PROVIDERS),
    model,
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
const usd = z.number().nonnegative();
const priceMeta = { source: z.string().min(1), checked: isoDate, note: z.string().optional() };
const priceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tokens'),
    inputPerMTok: usd,
    outputPerMTok: usd,
    longContext: z
      .strictObject({
        aboveInputTokens: z.number().int().positive(),
        inputPerMTok: usd,
        outputPerMTok: usd,
      })
      .optional(),
    ...priceMeta,
  }),
  z.strictObject({
    kind: z.literal('image'),
    /** By tier: `1K`/`2K`/`4K`, `quality/size` for OpenAI, `*` for any. */
    perImage: z.record(z.string().min(1), usd),
    usageTokens: z
      .strictObject({ textInputPerMTok: usd, imageInputPerMTok: usd, outputPerMTok: usd })
      .optional(),
    ...priceMeta,
  }),
  z.strictObject({
    kind: z.literal('video'),
    /** By resolution (`720p`…) or `*`. */
    perSecond: z.record(z.string().min(1), usd),
    minimumUsd: usd.optional(),
    ...priceMeta,
  }),
  z
    .strictObject({
      kind: z.literal('speech'),
      per1kChars: usd.optional(),
      perMinute: usd.optional(),
      ...priceMeta,
    })
    .refine((p) => (p.per1kChars === undefined) !== (p.perMinute === undefined), {
      message: 'give exactly one of per1kChars and perMinute',
    }),
]);

// Media steps. Each provider has its own fields; `none` turns generation off for the step.
const keyed = { model, apiKeyEnv: envName, baseURL: z.url().optional() };
const googleMedia = z.strictObject({ provider: z.literal('google'), ...keyed, pollIntervalMs });
const openaiImage = z.strictObject({
  provider: z.literal('openai'),
  ...keyed,
  quality: z.enum(OPENAI_IMAGE_QUALITIES).optional(),
});
const aggregatorFields = {
  ...keyed,
  params: z.record(z.string(), z.unknown()).optional(),
  promptField: z.string().min(1).optional(),
  aspectRatioField: z.union([z.string().min(1), z.literal(false)]).optional(),
  imageField: z.string().min(1).optional(),
  resultPath: resultPath.optional(),
  downloadHosts,
  pollIntervalMs,
};
const videoAggregatorFields = {
  ...aggregatorFields,
  durationField: z.union([z.string().min(1), z.literal(false)]).optional(),
  durationAsString: z.boolean().optional(),
};
const runway = z.strictObject({
  provider: z.literal('runway'),
  ...keyed,
  params: z.record(z.string(), z.unknown()).optional(),
  downloadHosts,
  pollIntervalMs,
});
const elevenlabs = z.strictObject({
  provider: z.literal('elevenlabs'),
  ...keyed,
  outputFormat: z
    .string()
    .regex(/^[a-z0-9]+_\d+(_\d+)?$/, 'e.g. mp3_44100_128')
    .optional(),
});
const none = z.strictObject({ provider: z.literal('none'), reason: z.string().optional() });

/** Header names whose value must come from the environment. */
const SECRET_HEADER = /auth|key|token|secret|cookie|signature|password|credential/i;
/** Literal values that look like credentials. */
const SECRET_VALUE = /^(bearer|basic|token|key)\s+\S/i;
/** Query parameters that would carry a secret in a URL. */
const SECRET_QUERY = /[?&](api[_-]?key|key|token|access[_-]?token|secret|signature|sig)=/i;

const TEMPLATE_FIELDS: Record<'image' | 'video' | 'voice', string[]> = {
  image: ['prompt', 'aspectRatio', 'resolution', 'n', 'referenceImage'],
  video: ['prompt', 'aspectRatio', 'durationSeconds', 'resolution', 'referenceImage'],
  voice: ['text', 'voice', 'format'],
};

const templateUrl = z
  .string()
  .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL')
  .refine((u) => !SECRET_QUERY.test(u), {
    message: 'secrets do not go in URLs; send them in a header as { env: NAME }',
  });

const httpStep = (step: 'image' | 'video' | 'voice') =>
  z
    .strictObject({
      provider: z.literal('http'),
      /** A name for the service's model, used in the cost log and the price key `http/<model>`. */
      model,
      request: z.strictObject({
        method: z.enum(['POST', 'PUT', 'GET']),
        url: templateUrl,
        headers: z.record(z.string().min(1), z.union([z.string(), envRef])).optional(),
        body: z.unknown().optional(),
      }),
      result: z.strictObject({
        path: resultPath.optional(),
        as: z.enum(['url', 'base64', 'bytes']),
        mimeType: z
          .string()
          .regex(/^[a-z]+\/[\w.+-]+$/)
          .optional(),
      }),
      poll: z
        .strictObject({
          url: templateUrl,
          jobIdPath: resultPath,
          statusPath: resultPath,
          doneValues: z.array(z.string()).min(1),
          failedValues: z.array(z.string()).optional(),
          refusedValues: z.array(z.string()).optional(),
          errorPath: resultPath.optional(),
          intervalMs: pollIntervalMs,
          cancel: z
            .strictObject({ method: z.enum(['POST', 'DELETE', 'PUT']), url: templateUrl })
            .optional(),
        })
        .optional(),
      contentPolicyCodes: z.array(z.string()).optional(),
      downloadHosts,
      /** The service's price; the same as an entry under `prices` keyed `http/<model>`. */
      price: priceSchema.optional(),
    })
    .superRefine((s, ctx) => {
      for (const [name, value] of Object.entries(s.request.headers ?? {})) {
        if (typeof value !== 'string') continue;
        if (SECRET_HEADER.test(name) || SECRET_VALUE.test(value)) {
          ctx.addIssue({
            code: 'custom',
            path: ['request', 'headers', name],
            message: 'a secret header value must be { env: NAME }, never written in the config',
          });
        }
      }
      if (s.result.as === 'bytes' && s.poll) {
        ctx.addIssue({
          code: 'custom',
          path: ['result', 'as'],
          message: 'bytes is for a service that answers with the file itself; it cannot poll',
        });
      }
      const templates = [s.request.url, s.request.body, s.poll?.url, s.poll?.cancel?.url];
      for (const bad of malformedPlaceholders(templates)) {
        ctx.addIssue({
          code: 'custom',
          path: ['request'],
          message: `${bad} is not a template field; fields are {{name}} with letters, digits and _`,
        });
      }
      const allowed = new Set(TEMPLATE_FIELDS[step]);
      for (const name of [...placeholders(s.request.url), ...placeholders(s.request.body)]) {
        if (!allowed.has(name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['request'],
            message: `unknown template field {{${name}}} for the ${step} step (known: ${[...allowed].join(', ')})`,
          });
        }
      }
      for (const url of [s.poll?.url, s.poll?.cancel?.url]) {
        for (const name of placeholders(url ?? '')) {
          if (name !== 'jobId') {
            ctx.addIssue({
              code: 'custom',
              path: ['poll'],
              message: `poll and cancel URLs know only {{jobId}}, not {{${name}}}`,
            });
          }
        }
      }
      if (placeholders(s.request.headers).length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['request', 'headers'],
          message: 'header values cannot use template fields',
        });
      }
    });

const imageStepSchema = z.discriminatedUnion('provider', [
  googleMedia,
  openaiImage,
  z.strictObject({ provider: z.literal('fal'), ...aggregatorFields }),
  z.strictObject({ provider: z.literal('replicate'), ...aggregatorFields }),
  httpStep('image'),
  none,
]);
const videoStepSchema = z.discriminatedUnion('provider', [
  googleMedia,
  z.strictObject({ provider: z.literal('fal'), ...videoAggregatorFields }),
  z.strictObject({ provider: z.literal('replicate'), ...videoAggregatorFields }),
  runway,
  httpStep('video'),
  none,
]);
const voiceStepSchema = z.discriminatedUnion('provider', [
  googleMedia,
  elevenlabs,
  httpStep('voice'),
  none,
]);
export type ImageStepConfig = z.infer<typeof imageStepSchema>;
export type VideoStepConfig = z.infer<typeof videoStepSchema>;
export type VoiceStepConfig = z.infer<typeof voiceStepSchema>;

export const modelsConfigSchema = z.strictObject({
  steps: z.strictObject({
    plan: stepModelSchema,
    draft: stepModelSchema,
    check: stepModelSchema,
    image: imageStepSchema.optional(),
    video: videoStepSchema.optional(),
    voice: voiceStepSchema.optional(),
  }),
  /** Extra or replacement prices, keyed `provider/model`. */
  prices: z
    .record(z.string().regex(/^[a-z-]+\/.+$/, 'key must be provider/model'), priceSchema)
    .optional(),
});
export type ModelsConfig = z.infer<typeof modelsConfigSchema>;

/** Keys that look like a secret placed in the config file instead of the environment. */
const SECRET_KEY = /^(api[_-]?key|apikey|key|secret|token|password|authorization)$/i;

/** Secret-looking keys, unless their value is an `{ env: NAME }` reference. */
function findSecretKeys(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => findSecretKeys(v, [...path, String(i)]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(SECRET_KEY.test(key) && !isEnvRef(v) ? [[...path, key].join('.')] : []),
    ...(isEnvRef(v) ? [] : findSecretKeys(v, [...path, key])),
  ]);
}

/** Validates a parsed models config (from YAML or JSON). */
export function parseModelsConfig(raw: unknown): ModelsConfig {
  const secrets = findSecretKeys(raw);
  if (secrets.length > 0) {
    throw new ModelConfigError(
      `API keys do not belong in the models config (found ${secrets.join(', ')}). ` +
        'Put the key in an environment variable and name that variable in apiKeyEnv ' +
        '(for the http provider, write the value as { env: NAME }).',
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
  video?: VideoModel;
  voice?: SpeechModel;
}

/** What createStepModels built: the steps it could build, and why each other step could not. */
export interface StepModels {
  models: Partial<Models>;
  /** Per configured step that could not be built, what is wrong (a missing key, no price…). */
  problems: Partial<Record<ModelStep, string[]>>;
}

const PRICE_KIND: Record<ModelStep, PriceEntry['kind']> = {
  plan: 'tokens',
  draft: 'tokens',
  check: 'tokens',
  image: 'image',
  video: 'video',
  voice: 'speech',
};

const AGGREGATOR_KEYS = [
  'params',
  'promptField',
  'aspectRatioField',
  'durationField',
  'durationAsString',
  'imageField',
  'resultPath',
  'downloadHosts',
  'pollIntervalMs',
] as const;

/**
 * Builds one model per configured step, step by step: a step whose key variable is not set,
 * whose model has no price or whose provider lacks the capability is left out and its problem
 * reported, and the other steps are still built. A server uses this so one missing key fails
 * only the step that needs it. A step set to `provider: none` gets a model that returns
 * NoGenerationConfigured.
 */
export function createStepModels(config: ModelsConfig, deps: CreateModelsDeps): StepModels {
  const httpPrices: PriceTable = {};
  for (const step of [config.steps.image, config.steps.video, config.steps.voice]) {
    if (step?.provider === 'http' && step.price) {
      httpPrices[priceKey('http', step.model)] = step.price as PriceEntry;
    }
  }
  const prices = mergePrices({ ...(config.prices as PriceTable | undefined), ...httpPrices });
  const problems: Partial<Record<ModelStep, string[]>> = {};
  const problem = (step: ModelStep, message: string) => {
    (problems[step] ??= []).push(message);
  };

  const adapterOptions = (
    step: ModelStep,
    s: { provider: Provider; model: string; apiKeyEnv?: string; baseURL?: string },
  ): AdapterOptions | undefined => {
    let apiKey: string | undefined;
    if (s.apiKeyEnv !== undefined) {
      apiKey = deps.env[s.apiKeyEnv];
      if (!apiKey) {
        problem(step, `environment variable ${s.apiKeyEnv} is not set`);
        return undefined;
      }
    }
    const price: PriceEntry | undefined = prices[priceKey(s.provider, s.model)];
    const wantedKind = PRICE_KIND[step];
    if (price?.kind !== wantedKind) {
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

  /** The http adapter's options, once every env variable it references is set. */
  const httpOptions = (
    step: ModelStep,
    s: Extract<ImageStepConfig | VideoStepConfig | VoiceStepConfig, { provider: 'http' }>,
  ) => {
    const http: HttpAdapterConfig = {
      request: s.request,
      result: s.result,
      ...(s.poll ? { poll: s.poll } : {}),
      ...(s.contentPolicyCodes ? { contentPolicyCodes: s.contentPolicyCodes } : {}),
      ...(s.downloadHosts ? { downloadHosts: s.downloadHosts } : {}),
    };
    const names = [...new Set(envRefs(http))];
    const missing = names.filter((name) => !deps.env[name]);
    for (const name of missing) problem(step, `environment variable ${name} is not set`);
    const options = adapterOptions(step, { provider: 'http', model: s.model });
    if (missing.length > 0 || !options) return undefined;
    const env = Object.fromEntries(names.map((name) => [name, deps.env[name]]));
    return { ...options, http, env };
  };

  const aggregator = (options: AdapterOptions, s: Partial<AggregatorOptions>) => {
    const out: AggregatorOptions = { ...options };
    for (const key of AGGREGATOR_KEYS) {
      if (s[key] !== undefined) Object.assign(out, { [key]: s[key] });
    }
    return out;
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

  const image = (s: ImageStepConfig): ImageModel | undefined => {
    if (s.provider === 'none') return createNoImageModel(s.reason);
    if (s.provider === 'http') {
      const options = httpOptions('image', s);
      return options && createHttpImageModel(options);
    }
    const options = adapterOptions('image', s);
    if (!options) return undefined;
    switch (s.provider) {
      case 'google':
        return createGoogleImageModel(options);
      case 'openai':
        return createOpenAIImageModel({ ...options, ...(s.quality ? { quality: s.quality } : {}) });
      case 'fal':
        return createFalImageModel(aggregator(options, s));
      case 'replicate':
        return createReplicateImageModel(aggregator(options, s));
    }
  };

  const video = (s: VideoStepConfig): VideoModel | undefined => {
    if (s.provider === 'none') return createNoVideoModel(s.reason);
    if (s.provider === 'http') {
      const options = httpOptions('video', s);
      return options && createHttpVideoModel(options);
    }
    const options = adapterOptions('video', s);
    if (!options) return undefined;
    switch (s.provider) {
      case 'google':
        return createGoogleVideoModel({
          ...options,
          ...(s.pollIntervalMs ? { pollIntervalMs: s.pollIntervalMs } : {}),
        });
      case 'fal':
        return createFalVideoModel(aggregator(options, s));
      case 'replicate':
        return createReplicateVideoModel(aggregator(options, s));
      case 'runway':
        return createRunwayVideoModel({
          ...options,
          ...(s.params ? { params: s.params } : {}),
          ...(s.downloadHosts ? { downloadHosts: s.downloadHosts } : {}),
          ...(s.pollIntervalMs ? { pollIntervalMs: s.pollIntervalMs } : {}),
        });
    }
  };

  const voice = (s: VoiceStepConfig): SpeechModel | undefined => {
    if (s.provider === 'none') return createNoSpeechModel(s.reason);
    if (s.provider === 'http') {
      const options = httpOptions('voice', s);
      return options && createHttpSpeechModel(options);
    }
    const options = adapterOptions('voice', s);
    if (!options) return undefined;
    switch (s.provider) {
      case 'google':
        return createGoogleSpeechModel(options);
      case 'elevenlabs':
        return createElevenLabsSpeechModel({
          ...options,
          ...(s.outputFormat ? { outputFormat: s.outputFormat } : {}),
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
  const builtImage = config.steps.image && image(config.steps.image);
  if (builtImage) models.image = builtImage;
  const builtVideo = config.steps.video && video(config.steps.video);
  if (builtVideo) models.video = builtVideo;
  const builtVoice = config.steps.voice && voice(config.steps.voice);
  if (builtVoice) models.voice = builtVoice;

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
