import type { CostStep } from '@social-autopilot/core';
import type { BudgetRefusalReason } from './budget.js';
import type { Provider, Usage } from './types.js';

export interface LlmErrorOptions {
  provider: Provider;
  status?: number;
  requestId?: string;
  retryable?: boolean;
  cause?: unknown;
}

/** Base class for every error an adapter throws. Messages never contain API keys. */
export class LlmError extends Error {
  readonly provider: Provider;
  readonly status: number | undefined;
  readonly requestId: string | undefined;
  /** Whether a retry with backoff may succeed. Only rate-limit and server errors can be. */
  readonly retryable: boolean;

  constructor(message: string, options: LlmErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'LlmError';
    this.provider = options.provider;
    this.status = options.status;
    this.requestId = options.requestId;
    this.retryable = options.retryable ?? false;
  }
}

/** 401/403: the key is missing, wrong, revoked or lacks permission. Never retried. */
export class AuthError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'AuthError';
  }
}

/** 429. `retryAfterMs` comes from the provider's retry headers when it sends them. */
export class RateLimitError extends LlmError {
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: LlmErrorOptions & { retryAfterMs?: number }) {
    super(message, { ...options, retryable: options.retryable ?? true });
    this.name = 'RateLimitError';
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** Out of credit or over a spend limit (402, or a 429 that says so). Never retried. */
export class QuotaError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'QuotaError';
  }
}

/** The call's deadline passed before a response arrived. */
export class DeadlineError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'DeadlineError';
  }
}

/** 400/404/413/422: the request itself is wrong. Never retried. */
export class InvalidRequestError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'InvalidRequestError';
  }
}

/** 5xx, 529, 408 or a network failure. Retried unless the provider says `x-should-retry: false`. */
export class ServerError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: options.retryable ?? true });
    this.name = 'ServerError';
  }
}

/**
 * The provider answered 200 but the body could not be used (e.g. tool arguments that are not
 * JSON). `usage` is set when the body reported it, so the cost is still recorded.
 */
export class InvalidResponseError extends LlmError {
  readonly usage: Usage | undefined;

  constructor(message: string, options: LlmErrorOptions & { usage?: Usage }) {
    super(message, { ...options, retryable: false });
    this.name = 'InvalidResponseError';
    this.usage = options.usage;
  }
}

/**
 * The provider refused the prompt or its output on content-policy grounds (OpenAI
 * `moderation_blocked`, fal `content_policy_violation`, Runway `SAFETY.*`, Gemini `safety`…).
 * Never retried: the same prompt gets the same answer. Change the prompt or use the media library.
 */
export class ContentPolicyError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'ContentPolicyError';
  }
}

/**
 * A generated file could not be fetched safely: not https, a host the provider does not serve
 * media from, over the size cap, or the wrong content type. Never retried.
 */
export class MediaDownloadError extends LlmError {
  constructor(message: string, options: LlmErrorOptions) {
    super(message, { ...options, retryable: false });
    this.name = 'MediaDownloadError';
  }
}

/** The budget refused the call (AI off, step off, or over the weekly cap). No call was made. */
export class BudgetRefusedError extends Error {
  constructor(
    readonly provider: Provider,
    readonly step: CostStep,
    readonly reason: BudgetRefusalReason,
    detail: string,
  ) {
    super(`${provider}: budget refused the ${step} call (${reason}): ${detail}`);
    this.name = 'BudgetRefusedError';
  }
}

/**
 * The model has no entry in the price table, so its cost is unknown and cannot be checked
 * against the weekly cap. No call was made. Price it under `prices` in the models config.
 */
export class UnpricedModelError extends Error {
  constructor(
    readonly provider: Provider,
    readonly model: string,
  ) {
    super(
      `${provider}/${model} has no price, so its cost is unknown and the budget cannot cover it. ` +
        `Add "${provider}/${model}" under prices in the models config (0 for a local model).`,
    );
    this.name = 'UnpricedModelError';
  }
}

/** A capability that has an interface but no adapter yet. */
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet: no adapter exists for it in @social-autopilot/llm.`);
    this.name = 'NotImplementedError';
  }
}

/** The models config is invalid, or names an API key variable that is not set. */
export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelConfigError';
  }
}
