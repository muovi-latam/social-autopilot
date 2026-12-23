import type { Budget } from '../budget.js';
import { InvalidResponseError } from '../errors.js';
import {
  type Clock,
  DEFAULT_RETRY,
  meteredCall,
  type RetryPolicy,
  systemClock,
} from '../metered.js';
import { type PriceEntry, textCost } from '../pricing.js';
import type { FetchLike, ModelStep, Provider, TextRequest, TextResult, Usage } from '../types.js';

export interface AdapterOptions {
  model: string;
  /** Read from the environment by createModels; never from the config file. */
  apiKey?: string;
  baseURL?: string;
  /** The step this model serves; budget reservations are made under it. */
  step: ModelStep;
  budget: Budget;
  /** Undefined when the model has no price: every call then throws UnpricedModelError. */
  price: PriceEntry | undefined;
  fetch?: FetchLike;
  retry?: RetryPolicy;
  clock?: Clock;
}

export const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Parses a JSON object of tool arguments, or throws InvalidResponseError carrying the usage. */
export function parseToolArguments(
  provider: Provider,
  raw: unknown,
  usage: Usage,
): Record<string, unknown> {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = raw.trim() === '' ? {} : (JSON.parse(raw) as unknown);
    } catch (cause) {
      throw new InvalidResponseError(`${provider}: tool call arguments are not valid JSON`, {
        provider,
        usage,
        cause,
      });
    }
  }
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidResponseError(`${provider}: tool call arguments are not a JSON object`, {
      provider,
      usage,
    });
  }
  return value as Record<string, unknown>;
}

export const num = (value: unknown): number => (typeof value === 'number' ? value : 0);

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A parsed provider response, before the budget has priced it. */
export type ParsedText = Omit<TextResult, 'costUsd'>;

const tokenCost = (cost: ReturnType<typeof textCost>, usage: Usage) => ({
  units: usage.inputTokens + usage.outputTokens,
  unit: 'tokens' as const,
  usd: cost.actualCost(usage),
});

/** Runs one text call through the budget and retry policy and fills in `costUsd`. */
export async function meteredText(
  provider: Provider,
  options: AdapterOptions,
  request: TextRequest,
  call: (signal: AbortSignal) => Promise<ParsedText>,
): Promise<TextResult> {
  const cost = textCost(options.price);
  const { result, usd } = await meteredCall({
    provider,
    model: options.model,
    step: options.step,
    budget: options.budget,
    estimateUsd: cost.estimateCost(request),
    deadlineMs: request.deadlineMs,
    retry: options.retry ?? DEFAULT_RETRY,
    clock: options.clock ?? systemClock,
    attempt: call,
    costOf: (r) => tokenCost(cost, r.usage),
    costOfFailure: (error) => (error.usage ? tokenCost(cost, error.usage) : null),
  });
  return { ...result, costUsd: usd };
}

/** The options a job-based (async) media model needs, from the adapter options. */
export function jobModelOptions(options: AdapterOptions) {
  return {
    step: options.step,
    budget: options.budget,
    price: options.price,
    fetch: options.fetch ?? defaultFetch,
    ...(options.retry ? { retry: options.retry } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
  };
}
