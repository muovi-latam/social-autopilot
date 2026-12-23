// The generic HTTP adapter: any image, video or speech API, or a company's own service, described
// in the models config instead of code. A step gives the request (method, URL, headers, a JSON
// body template with `{{prompt}}`-style fields), where the result is in the response (a small
// dot/bracket path) and, for an asynchronous API, how to poll (a URL with `{{jobId}}`, the status
// path and the values that mean done or failed). Header values that are secrets are written as
// `{ env: NAME }` and read from the environment; a literal secret in the config is refused.
//
// Template fields: image `prompt`, `aspectRatio`, `resolution`, `referenceImage` (data URL);
// video `prompt`, `aspectRatio`, `durationSeconds`, `resolution`, `referenceImage`; speech
// `text`, `voice`, `format`; poll and cancel URLs `jobId`.

import { Buffer } from 'node:buffer';
import {
  ContentPolicyError,
  InvalidRequestError,
  InvalidResponseError,
  ServerError,
} from '../errors.js';
import { requestBytes, requestJson } from '../http.js';
import { DEFAULT_RETRY, meteredCall, systemClock } from '../metered.js';
import {
  DEFAULT_MAX_BYTES,
  materialize,
  type MediaKind,
  type RawOutput,
} from '../media/download.js';
import {
  awaitJob,
  createJobImageModel,
  createJobVideoModel,
  type JobDriver,
  type JobHandle,
  type JobStatus,
} from '../media/jobs.js';
import { getPath, parsePath } from '../media/path.js';
import { type EnvRef, render, type TemplateVars } from '../media/template.js';
import { speechCost } from '../pricing.js';
import type {
  ImageGenerator,
  ImageRequest,
  SpeechGenerator,
  SpeechRequest,
  SpeechResult,
  VideoGenerator,
  VideoRequest,
} from '../types.js';
import { dataUrl, outputsFrom } from './aggregator.js';
import { type AdapterOptions, defaultFetch, jobModelOptions } from './common.js';

export interface HttpAdapterConfig {
  request: {
    method: 'POST' | 'PUT' | 'GET';
    url: string;
    headers?: Record<string, string | EnvRef>;
    body?: unknown;
  };
  result: {
    /** Where the media is: in the final response (the poll response when polling). */
    path?: string;
    /** `url` (downloaded with the checks), `base64`, or `bytes` (the response body is the file). */
    as: 'url' | 'base64' | 'bytes';
    /** Used when the response does not say. */
    mimeType?: string;
  };
  poll?: {
    url: string;
    /** Path to the job id in the submit response. */
    jobIdPath: string;
    statusPath: string;
    doneValues: string[];
    failedValues?: string[];
    /** Status values that mean the provider refused the prompt (ContentPolicyError). */
    refusedValues?: string[];
    /** Path to an error message in a failed poll response. */
    errorPath?: string;
    intervalMs?: number;
    /** How to cancel a job past its deadline, when the service can. */
    cancel?: { method: 'POST' | 'DELETE' | 'PUT'; url: string };
  };
  /** Error codes or types in an error body that mean a content-policy refusal. */
  contentPolicyCodes?: string[];
  /** Hosts generated files may come from; defaults to the request and poll URLs' hosts. */
  downloadHosts?: string[];
}

export interface HttpAdapterOptions extends AdapterOptions {
  http: HttpAdapterConfig;
  /** Values of the env variables the config references; checked when the model is built. */
  env: Record<string, string | undefined>;
}

type Request = ImageRequest | VideoRequest | SpeechRequest;

function varsOf(request: Request): TemplateVars {
  const first = 'referenceImages' in request ? request.referenceImages?.[0] : undefined;
  const ref = first ? { referenceImage: dataUrl(first) } : {};
  if ('text' in request)
    return { text: request.text, voice: request.voice, format: request.format };
  if ('size' in request) {
    return {
      prompt: request.prompt,
      aspectRatio: request.size.aspectRatio,
      resolution: request.size.resolution,
      n: 1,
      ...ref,
    };
  }
  return {
    prompt: request.prompt,
    aspectRatio: request.aspectRatio,
    durationSeconds: request.durationSeconds,
    resolution: request.resolution,
    ...ref,
  };
}

function hostOf(template: string): string {
  return new URL(template.replace(/\{\{[^}]*\}\}/g, 'x')).hostname;
}

function httpDriver<Req extends Request>(
  options: HttpAdapterOptions,
  kind: MediaKind,
): JobDriver<Req> {
  const { http, env } = options;
  const fetch = options.fetch ?? defaultFetch;
  const contentPolicy = new Set(http.contentPolicyCodes ?? []);
  const resultPath = http.result.path ? parsePath(http.result.path) : undefined;
  const poll = http.poll;
  const pollPaths = poll && {
    jobId: parsePath(poll.jobIdPath),
    status: parsePath(poll.statusPath),
    error: poll.errorPath ? parsePath(poll.errorPath) : undefined,
  };
  const headers = (vars: TemplateVars) =>
    render(http.request.headers ?? {}, vars, env) as Record<string, string>;
  const url = (template: string, vars: TemplateVars) =>
    String(render(template, vars, env, encodeURIComponent));
  const prepare = (vars: TemplateVars) => {
    try {
      return {
        url: url(http.request.url, vars),
        headers: headers(vars),
        body:
          http.request.method === 'GET' ? undefined : render(http.request.body ?? {}, vars, env),
      };
    } catch (error) {
      throw new InvalidRequestError(
        `http: ${error instanceof Error ? error.message : String(error)}`,
        {
          provider: 'http',
        },
      );
    }
  };

  const outputs = (response: unknown): RawOutput[] => {
    const value = resultPath ? getPath(response, resultPath) : response;
    const mime = http.result.mimeType;
    if (http.result.as === 'base64') {
      const list = Array.isArray(value) ? value : [value];
      return list
        .filter((v): v is string => typeof v === 'string')
        .map((data) => ({ data, ...(mime ? { mimeType: mime } : {}) }));
    }
    return outputsFrom(value).map((o) => ({ ...(mime ? { mimeType: mime } : {}), ...o }));
  };
  const done = (response: unknown): JobStatus => {
    const found = outputs(response);
    if (found.length === 0) {
      return {
        status: 'failed',
        error: new InvalidResponseError(
          `http: nothing at result path ${http.result.path ?? '(root)'}`,
          {
            provider: 'http',
          },
        ),
      };
    }
    return { status: 'done', outputs: found };
  };

  return {
    provider: 'http',
    model: options.model,
    pollIntervalMs: poll?.intervalMs ?? 3000,
    download: {
      allowedHosts: http.downloadHosts ?? [
        hostOf(http.request.url),
        ...(poll ? [hostOf(poll.url)] : []),
      ],
    },

    async submit(request, signal) {
      const vars = varsOf(request);
      const prepared = prepare(vars);
      const base = {
        provider: 'http' as const,
        method: http.request.method,
        url: prepared.url,
        headers: prepared.headers,
        ...(prepared.body === undefined ? {} : { body: prepared.body }),
        fetch,
        signal,
        contentPolicy,
      };
      if (http.result.as === 'bytes') {
        const { bytes, contentType } = await requestBytes({
          ...base,
          maxBytes: DEFAULT_MAX_BYTES[kind],
        });
        const mimeType = (contentType ?? '').split(';')[0]?.trim() || http.result.mimeType;
        return {
          jobId: 'sync',
          status: {
            status: 'done',
            outputs: [
              { data: Buffer.from(bytes).toString('base64'), ...(mimeType ? { mimeType } : {}) },
            ],
          },
        };
      }
      const response = await requestJson(base);
      if (!poll || !pollPaths) return { jobId: 'sync', status: done(response) };
      const jobId = getPath(response, pollPaths.jobId);
      if (typeof jobId !== 'string' && typeof jobId !== 'number') {
        throw new InvalidResponseError(`http: no job id at ${poll.jobIdPath}`, {
          provider: 'http',
        });
      }
      return { jobId: String(jobId) };
    },

    async status(job: JobHandle, signal): Promise<JobStatus> {
      if (!poll || !pollPaths) throw new Error('http: no poll configured');
      const vars = { jobId: job.jobId };
      const response = await requestJson({
        provider: 'http',
        method: 'GET',
        url: url(poll.url, vars),
        headers: headers(vars),
        fetch,
        signal,
        contentPolicy,
      });
      const status = String(getPath(response, pollPaths.status) ?? '');
      if (poll.doneValues.includes(status)) return done(response);
      const reason = pollPaths.error ? getPath(response, pollPaths.error) : undefined;
      const message = `http: job ${job.jobId} ${status}${typeof reason === 'string' ? `: ${reason}` : ''}`;
      if (poll.refusedValues?.includes(status)) {
        return { status: 'failed', error: new ContentPolicyError(message, { provider: 'http' }) };
      }
      if (poll.failedValues?.includes(status)) {
        return {
          status: 'failed',
          error: new ServerError(message, { provider: 'http', retryable: false }),
        };
      }
      return { status: 'pending' };
    },

    ...(poll?.cancel
      ? {
          async cancel(job: JobHandle, signal: AbortSignal) {
            const cancel = poll.cancel as NonNullable<typeof poll.cancel>;
            const vars = { jobId: job.jobId };
            await requestJson({
              provider: 'http',
              method: cancel.method,
              url: url(cancel.url, vars),
              headers: headers(vars),
              fetch,
              signal,
            });
          },
        }
      : {}),
  };
}

export function createHttpImageModel(options: HttpAdapterOptions): ImageGenerator {
  return createJobImageModel(httpDriver<ImageRequest>(options, 'image'), jobModelOptions(options));
}

export function createHttpVideoModel(options: HttpAdapterOptions): VideoGenerator {
  return createJobVideoModel(httpDriver<VideoRequest>(options, 'video'), jobModelOptions(options));
}

export function createHttpSpeechModel(options: HttpAdapterOptions): SpeechGenerator {
  const driver = httpDriver<SpeechRequest>(options, 'audio');
  const fetch = options.fetch ?? defaultFetch;
  const clock = options.clock ?? systemClock;
  const cost = speechCost(options.price);
  return {
    provider: 'http',
    model: options.model,
    async generate(request: SpeechRequest): Promise<SpeechResult> {
      const deadlineAt = clock.now() + request.deadlineMs;
      const { result, usd } = await meteredCall({
        provider: 'http',
        model: options.model,
        step: options.step,
        budget: options.budget,
        estimateUsd: cost.estimateCost(request),
        deadlineMs: request.deadlineMs,
        retry: options.retry ?? DEFAULT_RETRY,
        clock,
        attempt: async (signal) => {
          const job = await driver.submit(request, signal, deadlineAt);
          if (job.status?.status === 'failed') throw job.status.error;
          if (job.status?.status === 'done') return job.status;
          return awaitJob(driver, job, { clock, signal, deadlineAt });
        },
        costOf: () => ({
          units: request.text.length,
          unit: 'characters',
          usd: cost.actualCost({ characters: request.text.length }),
        }),
      });
      const first = result.outputs[0];
      if (!first)
        throw new InvalidResponseError('http: no audio in the result', { provider: 'http' });
      const audio = await materialize(first, {
        provider: 'http',
        kind: 'audio',
        policy: driver.download,
        fetch,
        signal: AbortSignal.timeout(Math.max(10_000, deadlineAt - clock.now())),
      });
      return {
        kind: 'generated',
        audio,
        model: options.model,
        costUsd: usd,
        label: { aiGenerated: true, provider: 'http', model: options.model },
      };
    },
  };
}
