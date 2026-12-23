// Runway API (Runway Dev): video generation tasks. Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - Primer (auth, version header, task lifecycle): https://docs.dev.runwayml.com/ai-context
// - Endpoint fields per model:  https://docs.dev.runwayml.com/api
// - Outputs:                    https://docs.dev.runwayml.com/assets/outputs
// - Task failures:              https://docs.dev.runwayml.com/errors/task-failures
// - HTTP errors:                https://docs.dev.runwayml.com/errors/errors
// - Moderation:                 https://docs.dev.runwayml.com/api-details/moderation
// - Prices (1 credit = $0.01):  https://docs.dev.runwayml.com/guides/pricing
//
// https://api.dev.runwayml.com with `Authorization: Bearer` and `X-Runway-Version: 2024-11-06`.
// POST /v1/text_to_video (or /v1/image_to_video with `promptImage` when a first frame is given)
// `{ model, promptText, ratio, duration }` answers `{ id }`. GET /v1/tasks/{id}: `status` is
// PENDING, THROTTLED, RUNNING, SUCCEEDED, FAILED or CANCELLED; SUCCEEDED has `output` URLs (they
// expire in 24-48 h) and `cost.credits`; FAILED has `failure` and `failureCode`. DELETE
// /v1/tasks/{id} cancels. `SAFETY.*` and `INPUT_PREPROCESSING.SAFETY.*` codes are moderation
// refusals (ContentPolicyError); moderated generations are billed like successful ones, so their
// reservation is settled, not released. Bodies are per model: gen4.5 takes ratio 1280:720 or
// 720:1280 (more on image to video) and an integer duration of 2 to 10 seconds; gen4_turbo is
// image to video only. Other models' fields go in `params`.

import {
  ContentPolicyError,
  InvalidRequestError,
  InvalidResponseError,
  ServerError,
} from '../errors.js';
import { requestJson } from '../http.js';
import { createJobVideoModel, type JobDriver, type JobStatus } from '../media/jobs.js';
import type { VideoGenerator, VideoRequest } from '../types.js';
import { dataUrl } from './aggregator.js';
import {
  type AdapterOptions,
  defaultFetch,
  isObject,
  jobModelOptions,
  trimSlash,
} from './common.js';

export const RUNWAY_BASE_URL = 'https://api.dev.runwayml.com';
export const RUNWAY_VERSION = '2024-11-06';
/** The output host the docs show; others can be added with downloadHosts. */
export const RUNWAY_MEDIA_HOSTS = ['dnznrvs05pmza.cloudfront.net'];
const USD_PER_CREDIT = 0.01;

/** Runway ratios per aspect ratio. */
const RATIOS: Record<string, string> = {
  '16:9': '1280:720',
  '9:16': '720:1280',
  '1:1': '960:960',
  '4:3': '1104:832',
  '3:4': '832:1104',
  '21:9': '1584:672',
};
const TEXT_TO_VIDEO_RATIOS = new Set(['1280:720', '720:1280']);

export interface RunwayOptions extends AdapterOptions {
  /** Extra body fields for the model (seed, contentModeration…). */
  params?: Record<string, unknown>;
  downloadHosts?: string[];
  pollIntervalMs?: number;
}

function runwayDriver(options: RunwayOptions): JobDriver<VideoRequest> {
  if (!options.apiKey) throw new Error('runway: an API key is required');
  const headers = {
    authorization: `Bearer ${options.apiKey}`,
    'x-runway-version': RUNWAY_VERSION,
  };
  const base = trimSlash(options.baseURL ?? RUNWAY_BASE_URL);
  const fetch = options.fetch ?? defaultFetch;
  const call = (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    signal: AbortSignal,
    body?: unknown,
  ) =>
    requestJson({
      provider: 'runway',
      method,
      url,
      headers,
      ...(body === undefined ? {} : { body }),
      fetch,
      signal,
    });

  return {
    provider: 'runway',
    model: options.model,
    // Runway: do not expect updates more often than every five seconds.
    pollIntervalMs: Math.max(5000, options.pollIntervalMs ?? 5000),
    download: { allowedHosts: [...RUNWAY_MEDIA_HOSTS, ...(options.downloadHosts ?? [])] },

    validate(request) {
      const ratio = RATIOS[request.aspectRatio];
      const fail = (why: string) => {
        throw new InvalidRequestError(`runway: ${why}`, { provider: 'runway' });
      };
      if (!ratio) fail(`aspect ratio ${request.aspectRatio} has no Runway ratio`);
      if (
        !Number.isInteger(request.durationSeconds) ||
        request.durationSeconds < 2 ||
        request.durationSeconds > 10
      ) {
        fail('duration must be a whole number of seconds from 2 to 10');
      }
      const toVideo = !request.referenceImages?.length;
      if (toVideo && options.model === 'gen4_turbo') fail('gen4_turbo needs a first-frame image');
      if (toVideo && ratio && !TEXT_TO_VIDEO_RATIOS.has(ratio)) {
        fail(`text to video takes 16:9 or 9:16, not ${request.aspectRatio}`);
      }
    },

    async submit(request, signal) {
      const first = request.referenceImages?.[0];
      const body: Record<string, unknown> = {
        ...options.params,
        model: options.model,
        promptText: request.prompt,
        ratio: RATIOS[request.aspectRatio],
        duration: request.durationSeconds,
        ...(first ? { promptImage: dataUrl(first) } : {}),
      };
      const path = first ? 'image_to_video' : 'text_to_video';
      const raw = await call('POST', `${base}/v1/${path}`, signal, body);
      if (!isObject(raw) || typeof raw.id !== 'string') {
        throw new InvalidResponseError('runway: the task has no id', { provider: 'runway' });
      }
      return { jobId: raw.id };
    },

    async status(job, signal): Promise<JobStatus> {
      const raw = await call('GET', `${base}/v1/tasks/${encodeURIComponent(job.jobId)}`, signal);
      if (!isObject(raw)) {
        throw new InvalidResponseError('runway: task is not an object', { provider: 'runway' });
      }
      const credits =
        isObject(raw.cost) && typeof raw.cost.credits === 'number' ? raw.cost.credits : undefined;
      const costUsd = credits !== undefined ? credits * USD_PER_CREDIT : undefined;
      switch (raw.status) {
        case 'PENDING':
        case 'THROTTLED':
        case 'RUNNING':
          return {
            status: 'pending',
            ...(typeof raw.progress === 'number' ? { progress: raw.progress } : {}),
          };
        case 'SUCCEEDED': {
          const urls = Array.isArray(raw.output)
            ? raw.output.filter((u): u is string => typeof u === 'string')
            : [];
          return {
            status: 'done',
            outputs: urls.map((url) => ({ url })),
            ...(costUsd !== undefined ? { costUsd } : {}),
          };
        }
        case 'FAILED':
        case 'CANCELLED':
          return runwayFailure(raw.status, raw.failure, raw.failureCode, costUsd);
        default:
          throw new InvalidResponseError(`runway: unknown status ${String(raw.status)}`, {
            provider: 'runway',
          });
      }
    },

    async cancel(job, signal) {
      await call('DELETE', `${base}/v1/tasks/${encodeURIComponent(job.jobId)}`, signal);
    },
  };
}

export function runwayFailure(
  status: unknown,
  failure: unknown,
  failureCode: unknown,
  costUsd: number | undefined,
): Extract<JobStatus, { status: 'failed' }> {
  const code = typeof failureCode === 'string' ? failureCode : '';
  const message = `runway: task ${String(status)}${code ? ` (${code})` : ''}: ${
    typeof failure === 'string' ? failure : 'no reason given'
  }`;
  const base = { provider: 'runway' as const };
  if (code.startsWith('SAFETY.') || code.startsWith('INPUT_PREPROCESSING.SAFETY')) {
    // Moderated generations cost the same as successful ones.
    return {
      status: 'failed',
      error: new ContentPolicyError(message, base),
      chargedUsd: costUsd ?? 'estimate',
    };
  }
  if (code.startsWith('ASSET.'))
    return { status: 'failed', error: new InvalidRequestError(message, base) };
  return { status: 'failed', error: new ServerError(message, { ...base, retryable: false }) };
}

export function createRunwayVideoModel(options: RunwayOptions): VideoGenerator {
  return createJobVideoModel(runwayDriver(options), jobModelOptions(options));
}
