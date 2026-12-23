// fal.ai Model APIs through the queue: any image or video model, named in config (`fal-ai/...`).
// Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - Queue API:       https://fal.ai/docs/model-endpoints/queue
// - Request errors:  https://fal.ai/docs/documentation/model-apis/request-errors
// - Model errors:    https://fal.ai/docs/documentation/model-apis/errors
// - Media and CDN:   https://fal.ai/docs/documentation/model-apis/media-expiration
// - Per-model schema and price: https://fal.ai/models/<endpoint-id>/llms.txt
//
// POST https://queue.fal.run/{endpoint} with `Authorization: Key …` and the model's input as the
// body; the answer carries `request_id`, `status_url`, `response_url` and `cancel_url` (use those,
// they hold only owner/app). GET status_url: `IN_QUEUE`, `IN_PROGRESS` or `COMPLETED`, with
// `error` and `error_type` when a completed request failed. GET response_url for the result:
// images in `images[]` and video in `video`, as `{ url, content_type, width, height }` on
// fal.media hosts. PUT cancel_url cancels (200 removed, 202 requested, 400 already done).
// A refused prompt answers 422 with `detail[].type: content_policy_violation`: ContentPolicyError.
// Prices are per model and per output: set the model's price under `prices` in the config.

import { ContentPolicyError, InvalidResponseError, ServerError } from '../errors.js';
import { requestJson } from '../http.js';
import { hostAllowed } from '../media/download.js';
import {
  createJobImageModel,
  createJobVideoModel,
  type JobDriver,
  type JobHandle,
  type JobStatus,
} from '../media/jobs.js';
import type { ImageGenerator, ImageRequest, VideoGenerator, VideoRequest } from '../types.js';
import { type AggregatorOptions, buildInput, extractOutputs } from './aggregator.js';
import { defaultFetch, isObject, jobModelOptions, trimSlash } from './common.js';

export const FAL_QUEUE_URL = 'https://queue.fal.run';
export const FAL_MEDIA_HOSTS = ['fal.media', '*.fal.media'];
const CONTENT_POLICY = new Set(['content_policy_violation']);

function falDriver<Req extends ImageRequest | VideoRequest>(
  options: AggregatorOptions,
  kind: 'image' | 'video',
): JobDriver<Req> {
  if (!options.apiKey) throw new Error('fal: an API key is required');
  const headers = { authorization: `Key ${options.apiKey}` };
  const base = trimSlash(options.baseURL ?? FAL_QUEUE_URL);
  const queueHost = new URL(base).hostname;
  const fetch = options.fetch ?? defaultFetch;
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, signal: AbortSignal, body?: unknown) =>
    requestJson({
      provider: 'fal',
      method,
      url,
      headers,
      ...(body === undefined ? {} : { body }),
      fetch,
      signal,
      contentPolicy: CONTENT_POLICY,
    });
  /** The key goes only to the queue host, whatever URL a response names. */
  const queueUrl = (value: unknown, what: string): string => {
    if (typeof value !== 'string') {
      throw new InvalidResponseError(`fal: the submit answer has no ${what}`, { provider: 'fal' });
    }
    const url = new URL(value);
    if (url.protocol !== 'https:' || !hostAllowed(url.hostname, [queueHost])) {
      throw new InvalidResponseError(`fal: ${what} is not on ${queueHost}`, { provider: 'fal' });
    }
    return url.toString();
  };

  return {
    provider: 'fal',
    model: options.model,
    pollIntervalMs: options.pollIntervalMs ?? (kind === 'video' ? 5000 : 1500),
    download: { allowedHosts: [...FAL_MEDIA_HOSTS, ...(options.downloadHosts ?? [])] },

    async submit(request, signal) {
      const raw = await call(
        'POST',
        `${base}/${options.model}`,
        signal,
        buildInput('fal', options, request),
      );
      if (!isObject(raw) || typeof raw.request_id !== 'string') {
        throw new InvalidResponseError('fal: the submit answer has no request_id', {
          provider: 'fal',
        });
      }
      return {
        jobId: raw.request_id,
        meta: {
          statusUrl: queueUrl(raw.status_url, 'status_url'),
          responseUrl: queueUrl(raw.response_url, 'response_url'),
          cancelUrl: queueUrl(raw.cancel_url, 'cancel_url'),
        },
      };
    },

    async status(job: JobHandle, signal): Promise<JobStatus> {
      const meta = job.meta ?? {};
      const raw = await call('GET', queueUrl(meta.statusUrl, 'status_url'), signal);
      const status = isObject(raw) ? raw.status : undefined;
      if (status === 'IN_QUEUE' || status === 'IN_PROGRESS') return { status: 'pending' };
      if (status !== 'COMPLETED' || !isObject(raw)) {
        throw new InvalidResponseError(`fal: unknown status ${String(status)}`, {
          provider: 'fal',
        });
      }
      if (typeof raw.error === 'string' || typeof raw.error_type === 'string') {
        return { status: 'failed', error: falFailure(raw.error, raw.error_type) };
      }
      const result = await call('GET', queueUrl(meta.responseUrl, 'response_url'), signal);
      const outputs = extractOutputs(
        result,
        options.resultPath,
        kind === 'image' ? ['images', 'image'] : ['video', 'videos'],
      );
      if (outputs.length === 0) {
        return {
          status: 'failed',
          error: new InvalidResponseError(`fal: no ${kind} in the result`, { provider: 'fal' }),
        };
      }
      return { status: 'done', outputs };
    },

    async cancel(job, signal) {
      await call('PUT', queueUrl(job.meta?.cancelUrl, 'cancel_url'), signal);
    },
  };
}

function falFailure(error: unknown, errorType: unknown) {
  const message =
    `fal: ${typeof error === 'string' ? error : 'request failed'}` +
    (typeof errorType === 'string' ? ` (${errorType})` : '');
  if (errorType === 'content_policy_violation')
    return new ContentPolicyError(message, { provider: 'fal' });
  // Job-level failures are not retried here; a later submit may succeed.
  return new ServerError(message, { provider: 'fal', retryable: false });
}

export function createFalImageModel(options: AggregatorOptions): ImageGenerator {
  return createJobImageModel(falDriver<ImageRequest>(options, 'image'), jobModelOptions(options));
}

export function createFalVideoModel(options: AggregatorOptions): VideoGenerator {
  return createJobVideoModel(falDriver<VideoRequest>(options, 'video'), jobModelOptions(options));
}
