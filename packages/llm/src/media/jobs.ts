// Asynchronous generation (fal queue, Replicate predictions, Runway tasks, Gemini background
// interactions, a generic poll URL): one driver per provider says how to submit, check and
// cancel a job; this file turns a driver into an ImageModel (submit and wait inside one budgeted
// call) or a job-based VideoModel (submit, poll, settle or release).

import type { Budget, CostRecord, Reservation } from '../budget.js';
import { DeadlineError, LlmError, ServerError } from '../errors.js';
import {
  type Clock,
  DEFAULT_RETRY,
  meteredCall,
  releaseAndThrow,
  reserveOrRefuse,
  type RetryPolicy,
  systemClock,
  withRetry,
} from '../metered.js';
import { imageCost, type PriceEntry, videoCost } from '../pricing.js';
import type {
  FetchLike,
  GeneratedMedia,
  ImageGenerator,
  ImageRequest,
  ImageResult,
  ModelStep,
  Provider,
  VideoGenerator,
  VideoJob,
  VideoPoll,
  VideoRequest,
  VideoResult,
} from '../types.js';
import { type DownloadPolicy, materialize, type RawOutput } from './download.js';

export type JobStatus =
  | { status: 'pending'; progress?: number }
  | { status: 'done'; outputs: RawOutput[]; costUsd?: number }
  | {
      status: 'failed';
      error: LlmError;
      /**
       * Set when the provider charges for this failure (Runway bills moderated generations):
       * a number in USD, or `estimate` when it charges but does not say how much.
       */
      chargedUsd?: number | 'estimate';
    };

export interface JobHandle {
  jobId: string;
  meta?: Record<string, string>;
}

export interface JobDriver<Req> {
  readonly provider: Provider;
  readonly model: string;
  /** Throws InvalidRequestError for a request the provider cannot serve, before any reservation. */
  validate?(request: Req): void;
  /** Starts the job. `status` is set when the provider answered with the final state at once. */
  submit(
    request: Req,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<JobHandle & { status?: JobStatus }>;
  status(job: JobHandle, signal: AbortSignal): Promise<JobStatus>;
  cancel?(job: JobHandle, signal: AbortSignal): Promise<void>;
  /** Where outputs may be downloaded from. */
  download: DownloadPolicy;
  pollIntervalMs: number;
}

export interface JobModelOptions {
  step: ModelStep;
  budget: Budget;
  price: PriceEntry | undefined;
  fetch: FetchLike;
  retry?: RetryPolicy;
  clock?: Clock;
}

/** Consecutive transient poll failures tolerated before the job is treated as failed. */
const MAX_POLL_ERRORS = 5;
/** How long a best-effort cancel may take after the deadline has passed. */
const CANCEL_GRACE_MS = 10_000;

/**
 * Polls until the job is done or failed. Transient poll errors (rate limits, 5xx) are retried at
 * the next interval; past the deadline the job is cancelled where the driver can and a
 * DeadlineError is thrown.
 */
export async function awaitJob<Req>(
  driver: JobDriver<Req>,
  job: JobHandle,
  options: { clock: Clock; signal: AbortSignal; deadlineAt: number },
): Promise<Extract<JobStatus, { status: 'done' }>> {
  const { clock, signal, deadlineAt } = options;
  let errors = 0;
  for (;;) {
    if (clock.now() >= deadlineAt || signal.aborted) return timeOut(driver, job);
    let status: JobStatus;
    try {
      status = await driver.status(job, signal);
      errors = 0;
    } catch (error) {
      if (signal.aborted) return timeOut(driver, job);
      if (!isTransient(error) || ++errors > MAX_POLL_ERRORS) throw error;
      status = { status: 'pending' };
    }
    if (status.status === 'done') return status;
    if (status.status === 'failed') throw status.error;
    const wait = Math.min(driver.pollIntervalMs, Math.max(0, deadlineAt - clock.now()));
    try {
      await clock.sleep(wait, signal);
    } catch {
      return timeOut(driver, job);
    }
  }
}

async function timeOut<Req>(driver: JobDriver<Req>, job: JobHandle): Promise<never> {
  await cancelQuietly(driver, job);
  throw new DeadlineError(
    `${driver.provider}: job ${job.jobId} did not finish before its deadline` +
      (driver.cancel ? '; it was cancelled' : ''),
    { provider: driver.provider },
  );
}

async function cancelQuietly<Req>(driver: JobDriver<Req>, job: JobHandle): Promise<void> {
  if (!driver.cancel) return;
  try {
    await driver.cancel(job, AbortSignal.timeout(CANCEL_GRACE_MS));
  } catch {
    // Best effort: the reservation is released either way.
  }
}

function isTransient(error: unknown): boolean {
  return error instanceof LlmError && error.retryable;
}

const label = (provider: Provider, model: string) => ({
  aiGenerated: true as const,
  provider,
  model,
});

/**
 * An ImageModel over an async driver. Each image is one budgeted call (reserve, submit, wait,
 * settle); downloads happen after the settle, so a failed download never un-records a paid image.
 */
export function createJobImageModel(
  driver: JobDriver<ImageRequest>,
  options: JobModelOptions,
  tierOf: (request: ImageRequest) => string | undefined = () => undefined,
): ImageGenerator {
  const clock = options.clock ?? systemClock;
  const cost = imageCost(options.price);
  return {
    provider: driver.provider,
    model: driver.model,
    async generate(request: ImageRequest): Promise<ImageResult> {
      driver.validate?.(request);
      const tier = tierOf(request);
      const deadlineAt = clock.now() + request.deadlineMs;
      const images: GeneratedMedia[] = [];
      let total = 0;
      for (let i = 0; i < request.n; i++) {
        const { result, usd } = await meteredCall({
          provider: driver.provider,
          model: driver.model,
          step: options.step,
          budget: options.budget,
          estimateUsd: cost.estimateCost({ ...request, n: 1 }, tier),
          deadlineMs: Math.max(0, deadlineAt - clock.now()),
          retry: options.retry ?? DEFAULT_RETRY,
          clock,
          attempt: async (signal) => {
            const job = await driver.submit({ ...request, n: 1 }, signal, deadlineAt);
            if (job.status?.status === 'failed') throw job.status.error;
            if (job.status?.status === 'done') return job.status;
            return awaitJob(driver, job, { clock, signal, deadlineAt });
          },
          costOf: (done) => ({
            units: Math.max(1, done.outputs.length),
            unit: 'images',
            usd:
              done.costUsd ??
              cost.actualCost({
                images: Math.max(1, done.outputs.length),
                ...tierArg(tier, request),
              }),
          }),
        });
        total += usd;
        const signal = AbortSignal.timeout(Math.max(1000, deadlineAt - clock.now()));
        for (const raw of result.outputs) {
          images.push(
            await materialize(raw, {
              provider: driver.provider,
              kind: 'image',
              policy: driver.download,
              fetch: options.fetch,
              signal,
            }),
          );
        }
      }
      return {
        kind: 'generated',
        images,
        model: driver.model,
        costUsd: total,
        label: label(driver.provider, driver.model),
      };
    },
  };
}

function tierArg(tier: string | undefined, request: ImageRequest) {
  return tier !== undefined
    ? { tier }
    : request.size.resolution !== undefined
      ? { resolution: request.size.resolution }
      : {};
}

/** A job-based VideoModel over an async driver. */
export function createJobVideoModel(
  driver: JobDriver<VideoRequest>,
  options: JobModelOptions,
): VideoGenerator {
  const clock = options.clock ?? systemClock;
  const retry = options.retry ?? DEFAULT_RETRY;
  const cost = videoCost(options.price);
  const { budget } = options;
  const { provider, model } = driver;
  /** Reservations this process already closed, so a repeated poll cannot settle twice. */
  const closed = new Set<string>();

  const record = (job: VideoJob, usd: number): CostRecord => ({
    step: job.reservation.step,
    provider,
    model,
    units: job.durationSeconds,
    unit: 'seconds',
    usd,
  });
  const close = async (job: VideoJob, how: 'release' | number) => {
    if (closed.has(job.reservation.reservationId)) return;
    closed.add(job.reservation.reservationId);
    if (how === 'release') await budget.release(job.reservation);
    else await budget.settle(job.reservation, record(job, how));
  };
  const handle = (job: VideoJob): JobHandle => ({
    jobId: job.jobId,
    ...(job.meta ? { meta: job.meta } : {}),
  });

  const finish = async (job: VideoJob, status: JobStatus): Promise<VideoPoll> => {
    if (status.status === 'pending') {
      if (clock.now() < job.deadlineAt) {
        return {
          status: 'pending',
          ...(status.progress !== undefined ? { progress: status.progress } : {}),
        };
      }
      await cancelQuietly(driver, handle(job));
      await close(job, 'release');
      return {
        status: 'failed',
        error: new DeadlineError(
          `${provider}: job ${job.jobId} did not finish before its deadline` +
            (driver.cancel ? '; it was cancelled' : ''),
          { provider },
        ),
      };
    }
    if (status.status === 'failed') {
      const charged = status.chargedUsd;
      await close(
        job,
        charged === undefined
          ? 'release'
          : charged === 'estimate'
            ? job.reservation.estimateUsd
            : charged,
      );
      return { status: 'failed', error: status.error };
    }
    const usd =
      status.costUsd ??
      cost.actualCost({
        seconds: job.durationSeconds,
        ...(job.resolution !== undefined ? { resolution: job.resolution } : {}),
      }) ??
      job.reservation.estimateUsd;
    await close(job, usd);
    try {
      const signal = AbortSignal.timeout(Math.max(30_000, job.deadlineAt - clock.now()));
      const videos: GeneratedMedia[] = [];
      for (const raw of status.outputs) {
        videos.push(
          await materialize(
            { durationSeconds: job.durationSeconds, ...raw },
            { provider, kind: 'video', policy: driver.download, fetch: options.fetch, signal },
          ),
        );
      }
      if (videos.length === 0) {
        throw new ServerError(`${provider}: the job finished without a video`, {
          provider,
          retryable: false,
        });
      }
      const video: VideoResult = {
        kind: 'generated',
        videos,
        model,
        costUsd: usd,
        label: label(provider, model),
      };
      return { status: 'done', video };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error : new Error(String(error)) };
    }
  };

  /** Final states a submit answered with at once, kept for the first poll in this process. */
  const immediate = new Map<string, JobStatus>();

  const self: VideoGenerator = {
    provider,
    model,

    async submit(request: VideoRequest): Promise<VideoJob> {
      driver.validate?.(request);
      const reservation: Reservation = await reserveOrRefuse({
        provider,
        model,
        step: options.step,
        budget,
        estimateUsd: cost.estimateCost(request),
      });
      const submittedAt = clock.now();
      const deadlineAt = submittedAt + request.deadlineMs;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DeadlineError(`${provider}: deadline passed`, { provider })),
        request.deadlineMs,
      );
      try {
        const started = await withRetry(
          (signal) => driver.submit(request, signal, deadlineAt),
          controller.signal,
          deadlineAt,
          { retry, clock, provider },
        );
        const job: VideoJob = {
          provider,
          model,
          jobId: started.jobId,
          reservation,
          submittedAt,
          deadlineAt,
          durationSeconds: request.durationSeconds,
          ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
          ...(started.meta ? { meta: started.meta } : {}),
        };
        if (started.status && started.status.status !== 'pending') {
          // Answered at once: keep the final state for the first poll.
          immediate.set(job.jobId, started.status);
        }
        return job;
      } catch (error) {
        return releaseAndThrow(budget, reservation, error, provider);
      } finally {
        clearTimeout(timer);
      }
    },

    async poll(job: VideoJob): Promise<VideoPoll> {
      const ready = immediate.get(job.jobId);
      if (ready) {
        immediate.delete(job.jobId);
        return finish(job, ready);
      }
      if (clock.now() >= job.deadlineAt) return finish(job, { status: 'pending' });
      let status: JobStatus;
      try {
        status = await driver.status(handle(job), AbortSignal.timeout(60_000));
      } catch (error) {
        if (isTransient(error)) return { status: 'pending' };
        status = {
          status: 'failed',
          error: error instanceof LlmError ? error : new ServerError(String(error), { provider }),
        };
      }
      return finish(job, status);
    },

    async release(job: VideoJob): Promise<void> {
      await close(job, 'release');
    },

    async generate(request: VideoRequest): Promise<VideoResult> {
      const job = await self.submit(request);
      const never = new AbortController().signal;
      for (;;) {
        const result = await self.poll(job);
        if (result.status === 'done') return result.video;
        if (result.status === 'failed') throw result.error;
        const wait = Math.min(driver.pollIntervalMs, Math.max(0, job.deadlineAt - clock.now()));
        await clock.sleep(wait, never);
      }
    },
  };
  if (driver.cancel) {
    const cancel = driver.cancel.bind(driver);
    self.cancel = async (job: VideoJob) => {
      try {
        await cancel(handle(job), AbortSignal.timeout(CANCEL_GRACE_MS));
      } finally {
        await close(job, 'release');
      }
    };
  }
  return self;
}
