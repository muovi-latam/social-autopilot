import {
  newSignalSchema,
  recordCostSchema,
  type CostStep,
  type NewSignal,
  type RecordCostInput,
} from '@social-autopilot/core';
import { z } from 'zod';

/**
 * The source plugin contract (docs/design.md §2).
 *
 * A plugin reads one kind of company source (a repository, a feed, team notes)
 * and turns what happened between `since` and `until` into signals. Signals are
 * brand-independent here: the server attaches them to a brand when it stores
 * them. Plugins never write to the database and never call a model.
 *
 * Every plugin runs through `runSource()`, which validates the config and the
 * output and applies the safety rules (secret scanner, PII guard, length caps).
 * A plugin must not rely on those rules to be lenient: they are the floor.
 */

/**
 * - `event`: something that happened once (a release, a merged pull request, a hire).
 * - `aggregate`: a count or an average over a period ("38 orders for blue mugs this week").
 * - `content`: something the company or the press published (a blog post, a news item).
 */
export const signalKindSchema = z.enum(['event', 'aggregate', 'content']);
export type SignalKind = z.infer<typeof signalKindSchema>;

export const SIGNAL_LIMITS = {
  sourceMax: 64,
  externalKeyMax: 200,
  summaryMax: 280,
  sourceUrlMax: 2048,
  payloadStringMax: 2000,
  payloadBytesMax: 16_384,
  signalsPerRunMax: 500,
} as const;

/**
 * A source signal is core's `newSignalSchema` without the brand (the server attaches
 * the brand when it stores it), with tighter rules: an `externalKey` is required so
 * a re-run never doubles a signal, summaries are short, payloads are JSON, and every
 * signal says what kind of fact it is.
 */
export const signalInputSchema = newSignalSchema.omit({ brandId: true }).extend({
  source: z.string().trim().min(1).max(SIGNAL_LIMITS.sourceMax),
  externalKey: z.string().trim().min(1).max(SIGNAL_LIMITS.externalKeyMax),
  kind: signalKindSchema,
  summary: z.string().trim().min(1).max(SIGNAL_LIMITS.summaryMax),
  sourceUrl: z
    .string()
    .max(SIGNAL_LIMITS.sourceUrlMax)
    .url()
    .refine((value) => /^https?:\/\//i.test(value), 'sourceUrl must be http(s)')
    .optional(),
  payload: z.record(z.string(), z.json()).default({}),
});
export type SignalInput = z.output<typeof signalInputSchema>;

/**
 * The server's input for storing a signal. The signals table has no `kind` column,
 * so the kind travels in `payload.kind`.
 */
export function toNewSignal(signal: SignalInput, brandId: string): NewSignal {
  return {
    brandId,
    source: signal.source,
    externalKey: signal.externalKey,
    summary: signal.summary,
    sourceUrl: signal.sourceUrl ?? null,
    observedAt: signal.observedAt,
    payload: { ...signal.payload, kind: signal.kind },
  };
}

/**
 * What a run cost, as core's `recordCostSchema` without the brand and step: every
 * source cost is recorded under the `collect` step. Free APIs still report their
 * request count with `usd: 0`, so usage is visible before it is billed.
 */
export const costInputSchema = recordCostSchema.pick({
  provider: true,
  model: true,
  units: true,
  unit: true,
  usd: true,
});
export type CostInput = z.input<typeof costInputSchema>;

export const SOURCE_COST_STEP = 'collect' satisfies CostStep;

export type SourceCost = z.output<typeof costInputSchema> & { step: typeof SOURCE_COST_STEP };

export function toRecordCost(cost: CostInput, brandId: string): RecordCostInput {
  return { ...costInputSchema.parse(cost), brandId, step: SOURCE_COST_STEP };
}

/** Something the run wants a person to see; never carries the offending text itself. */
export interface SourceWarning {
  code: string;
  message: string;
  externalKey?: string;
}

/** A secret a plugin can use, documented so the UI can ask for it. */
export interface SecretSpec {
  name: string;
  required: boolean;
  description: string;
}

export interface CollectContext<Config> {
  config: Config;
  /** Inclusive lower bound. */
  since: Date;
  /** Exclusive upper bound. */
  until: Date;
  /** Only the secrets this plugin declared, by name. Never log them. */
  secrets: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  /** Injected so tests never touch the network; `runSource` defaults it to global fetch. */
  fetch: typeof fetch;
  /** Injected so rate-limit waits are testable; aborts with `signal`. */
  sleep: (ms: number) => Promise<void>;
}

export interface CollectResult {
  signals: SignalInput[];
  costs: CostInput[];
  warnings?: SourceWarning[];
}

export interface SourcePlugin<Config> {
  /** Stable id, also the default `source` of its signals: `github`, `rss`, `manual`. */
  id: string;
  description: string;
  configSchema: z.ZodType<Config, unknown>;
  secrets: readonly SecretSpec[];
  collect(context: CollectContext<Config>): Promise<CollectResult>;
}

/** Helper that keeps the config type inferred from the schema. */
export function defineSource<Config>(plugin: SourcePlugin<Config>): SourcePlugin<Config> {
  return plugin;
}
