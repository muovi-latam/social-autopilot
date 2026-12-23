import { type Budget, COST_STEP, type CostRecord, type Reservation } from './budget.js';
import {
  BudgetRefusedError,
  DeadlineError,
  InvalidResponseError,
  LlmError,
  RateLimitError,
  ServerError,
  UnpricedModelError,
} from './errors.js';
import type { ModelStep, Provider } from './types.js';

export interface RetryPolicy {
  /** Retries after the first attempt. */
  maxRetries: number;
  baseDelayMs: number;
  /** Cap on the computed backoff; a provider's retry-after is honoured even when longer. */
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 3, baseDelayMs: 500, maxDelayMs: 8000 };

/** Time and randomness, injectable so tests run instantly and deterministically. */
export interface Clock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  random(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }),
};

/** A call's measured usage and cost; null `usd` means the model is unpriced. */
export interface MeasuredCost {
  units: number;
  unit: CostRecord['unit'];
  usd: number | null;
}

export interface MeteredCallOptions<T> {
  provider: Provider;
  model: string;
  step: ModelStep;
  budget: Budget;
  /** Null when the model has no price: the call is refused with UnpricedModelError. */
  estimateUsd: number | null;
  deadlineMs: number;
  retry: RetryPolicy;
  clock: Clock;
  /** One provider call; must honour `signal`. */
  attempt: (signal: AbortSignal) => Promise<T>;
  costOf: (result: T) => MeasuredCost;
  /** Cost of a failure that still reported usage (see InvalidResponseError). */
  costOfFailure?: (error: InvalidResponseError) => MeasuredCost | null;
}

/**
 * Price check → reserve → call (with retries on rate-limit and server errors, inside the
 * deadline) → settle, or release on failure. Nothing reaches the network unless the model is
 * priced and the budget accepted the reservation.
 */
export async function meteredCall<T>(
  options: MeteredCallOptions<T>,
): Promise<{ result: T; usd: number }> {
  const { budget, clock, provider, model } = options;
  if (options.estimateUsd === null) throw new UnpricedModelError(provider, model);
  const step = COST_STEP[options.step];
  const reserved = await budget.reserve({
    step,
    estimateUsd: options.estimateUsd,
    provider,
    model,
  });
  if (!reserved.ok) throw new BudgetRefusedError(provider, step, reserved.reason, reserved.message);
  const reservation: Reservation = {
    reservationId: reserved.reservationId,
    step,
    estimateUsd: options.estimateUsd,
  };
  const record = (measured: MeasuredCost): CostRecord => ({
    step,
    provider,
    model,
    units: measured.units,
    unit: measured.unit,
    // A priced model always yields a cost; the estimate is a conservative stand-in otherwise.
    usd: measured.usd ?? reservation.estimateUsd,
  });

  const controller = new AbortController();
  const deadlineAt = clock.now() + options.deadlineMs;
  const timer = setTimeout(
    () => controller.abort(new DeadlineError(`${provider}: deadline passed`, { provider })),
    options.deadlineMs,
  );

  let result: T;
  try {
    result = await withRetry(options.attempt, controller.signal, deadlineAt, options);
  } catch (error) {
    clearTimeout(timer);
    const failureCost =
      error instanceof InvalidResponseError && error.usage && options.costOfFailure
        ? options.costOfFailure(error)
        : null;
    if (failureCost) {
      await budget.settle(reservation, record(failureCost));
      throw error;
    }
    try {
      await budget.release(reservation);
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        `${provider}: call failed and its budget reservation could not be released`,
        { cause: releaseError },
      );
    }
    throw error;
  }
  clearTimeout(timer);
  const cost = record(options.costOf(result));
  await budget.settle(reservation, cost);
  return { result, usd: cost.usd };
}

async function withRetry<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  deadlineAt: number,
  options: Pick<MeteredCallOptions<T>, 'retry' | 'clock' | 'provider'>,
): Promise<T> {
  const { retry, clock, provider } = options;
  for (let n = 0; ; n++) {
    try {
      return await attempt(signal);
    } catch (error) {
      if (!isRetryable(error) || n >= retry.maxRetries) throw error;
      const delay =
        error instanceof RateLimitError && error.retryAfterMs !== undefined
          ? error.retryAfterMs
          : backoff(n, retry, clock);
      // Waiting past the deadline cannot succeed: surface the real cause now.
      if (clock.now() + delay >= deadlineAt) throw error;
      try {
        await clock.sleep(delay, signal);
      } catch (sleepError) {
        throw new DeadlineError(`${provider}: deadline passed while waiting to retry`, {
          provider,
          cause: sleepError,
        });
      }
    }
  }
}

function isRetryable(error: unknown): error is LlmError {
  return (
    error instanceof LlmError &&
    error.retryable &&
    (error instanceof RateLimitError || error instanceof ServerError)
  );
}

/** Exponential backoff with equal jitter: half fixed, half random. */
function backoff(n: number, retry: RetryPolicy, clock: Clock): number {
  const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** n);
  return ceiling / 2 + (ceiling / 2) * clock.random();
}
