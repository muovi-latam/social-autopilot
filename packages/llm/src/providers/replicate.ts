// Replicate predictions: any image or video model, named in config (`owner/name` for an official
// model, `owner/name:version` for a version). Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - HTTP API reference: https://replicate.com/docs/reference/http
//   (models.predictions.create, predictions.create, predictions.get, predictions.cancel)
//
// POST https://api.replicate.com/v1/models/{owner}/{name}/predictions `{ input }`, or
// POST /v1/predictions `{ version, input }`, with `Authorization: Bearer`. `Cancel-After` makes
// Replicate cancel a prediction that outlives the deadline on its own (minimum 5 s). The answer is
// a prediction `{ id, status, output, error, urls { get, cancel } }`; status is `starting`,
// `processing`, `succeeded`, `failed` or `canceled`. GET /v1/predictions/{id} polls,
// POST /v1/predictions/{id}/cancel cancels. Output files are HTTPS URLs on `replicate.delivery`
// and its subdomains, fetched with the Authorization header; inputs and outputs are removed after
// an hour. A failed prediction carries only a free-text `error`: one that names a safety or NSFW
// filter is reported as ContentPolicyError (a heuristic: Replicate has no refusal code).
// Prices are per model: set the model's price under `prices` in the config.

import { ContentPolicyError, InvalidResponseError, ServerError } from '../errors.js';
import { requestJson } from '../http.js';
import {
  createJobImageModel,
  createJobVideoModel,
  type JobDriver,
  type JobStatus,
} from '../media/jobs.js';
import type { ImageGenerator, ImageRequest, VideoGenerator, VideoRequest } from '../types.js';
import { type AggregatorOptions, buildInput, extractOutputs } from './aggregator.js';
import { defaultFetch, isObject, jobModelOptions, trimSlash } from './common.js';

export const REPLICATE_BASE_URL = 'https://api.replicate.com';
export const REPLICATE_MEDIA_HOSTS = ['replicate.delivery', '*.replicate.delivery'];
const REFUSAL = /\b(nsfw|safety|content polic|moderat|flagged|sensitive content)/i;

/** Where to create a prediction for `owner/name` or `owner/name:version`. */
export function replicateCreate(base: string, model: string): { url: string; version?: string } {
  const [name, version] = model.split(':');
  const [owner, slug] = (name ?? '').split('/');
  if (!owner || !slug)
    throw new Error(`replicate: model must be owner/name[:version], got ${model}`);
  if (version) return { url: `${base}/v1/predictions`, version };
  return {
    url: `${base}/v1/models/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}/predictions`,
  };
}

const outputPath = (path: string) => (path.startsWith('[') ? `output${path}` : `output.${path}`);

function replicateDriver<Req extends ImageRequest | VideoRequest>(
  options: AggregatorOptions,
  kind: 'image' | 'video',
): JobDriver<Req> {
  if (!options.apiKey) throw new Error('replicate: an API key is required');
  const authorization = `Bearer ${options.apiKey}`;
  const base = trimSlash(options.baseURL ?? REPLICATE_BASE_URL);
  const fetch = options.fetch ?? defaultFetch;
  const create = replicateCreate(base, options.model);
  const call = (
    method: 'GET' | 'POST',
    url: string,
    signal: AbortSignal,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    requestJson({
      provider: 'replicate',
      method,
      url,
      headers: { authorization, ...extra },
      ...(body === undefined ? {} : { body }),
      fetch,
      signal,
    });

  const toStatus = (raw: unknown): JobStatus => {
    if (!isObject(raw)) {
      throw new InvalidResponseError('replicate: prediction is not an object', {
        provider: 'replicate',
      });
    }
    switch (raw.status) {
      case 'starting':
      case 'processing':
        return { status: 'pending' };
      case 'succeeded': {
        const outputs = extractOutputs(
          raw,
          options.resultPath ? outputPath(options.resultPath) : undefined,
          ['output'],
        );
        if (outputs.length === 0) {
          return {
            status: 'failed',
            error: new InvalidResponseError(`replicate: no ${kind} in the output`, {
              provider: 'replicate',
            }),
          };
        }
        return { status: 'done', outputs };
      }
      case 'failed':
      case 'canceled': {
        const message = `replicate: prediction ${raw.status}: ${
          typeof raw.error === 'string' ? raw.error : 'no error given'
        }`;
        const error = REFUSAL.test(message)
          ? new ContentPolicyError(message, { provider: 'replicate' })
          : new ServerError(message, { provider: 'replicate', retryable: false });
        return { status: 'failed', error };
      }
      default:
        throw new InvalidResponseError(`replicate: unknown status ${String(raw.status)}`, {
          provider: 'replicate',
        });
    }
  };

  return {
    provider: 'replicate',
    model: options.model,
    pollIntervalMs: options.pollIntervalMs ?? (kind === 'video' ? 5000 : 1500),
    download: {
      allowedHosts: [...REPLICATE_MEDIA_HOSTS, ...(options.downloadHosts ?? [])],
      authHeaders: { authorization },
      authHosts: REPLICATE_MEDIA_HOSTS,
    },

    async submit(request, signal) {
      const input = buildInput('replicate', options, request);
      const cancelAfter = Math.max(5, Math.ceil(request.deadlineMs / 1000));
      const raw = await call(
        'POST',
        create.url,
        signal,
        create.version ? { version: create.version, input } : { input },
        { 'cancel-after': `${cancelAfter}s` },
      );
      if (!isObject(raw) || typeof raw.id !== 'string') {
        throw new InvalidResponseError('replicate: the prediction has no id', {
          provider: 'replicate',
        });
      }
      const status = toStatus(raw);
      return { jobId: raw.id, ...(status.status !== 'pending' ? { status } : {}) };
    },

    async status(job, signal) {
      return toStatus(
        await call('GET', `${base}/v1/predictions/${encodeURIComponent(job.jobId)}`, signal),
      );
    },

    async cancel(job, signal) {
      await call('POST', `${base}/v1/predictions/${encodeURIComponent(job.jobId)}/cancel`, signal);
    },
  };
}

export function createReplicateImageModel(options: AggregatorOptions): ImageGenerator {
  return createJobImageModel(
    replicateDriver<ImageRequest>(options, 'image'),
    jobModelOptions(options),
  );
}

export function createReplicateVideoModel(options: AggregatorOptions): VideoGenerator {
  return createJobVideoModel(
    replicateDriver<VideoRequest>(options, 'video'),
    jobModelOptions(options),
  );
}
