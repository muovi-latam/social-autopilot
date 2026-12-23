// Google Gemini API: video with Gemini Omni Flash and speech with the Gemini TTS models, both
// through the Interactions API. Plain fetch, no SDK.
//
// Veo on the Gemini API: the Veo 3.1 preview models were shut down on 2026-10-22 and the docs
// point to Gemini Omni Flash (`gemini-omni-1.2-flash`) instead, so that is the Google video model.
// Its generation runs as a background interaction (the replacement for the old long-running
// operation): create with `background: true`, poll until `status` is final, cancel if needed.
//
// Docs (checked 2026-12-23):
// - Veo shut down:        https://aistudio.google.com/docs/video
// - Omni video:           https://aistudio.google.com/docs/omni
// - Omni model and price: https://aistudio.google.com/docs/models/gemini-omni-flash
// - Background execution: https://aistudio.google.com/docs/background-execution
// - Get / cancel:         https://aistudio.google.com/api-reference/interactions-api/get-interaction-by-id
//                         https://aistudio.google.com/api-reference/interactions-api/cancel-interaction-by-id
// - Errors:               https://aistudio.google.com/docs/api-errors
// - Text to speech:       https://aistudio.google.com/docs/speech-generation
// - Prices:               https://aistudio.google.com/docs/pricing
//
// POST {baseURL}/v1beta/interactions with `x-goog-api-key`. Video: `{ model, input,
// response_format: { type: video, aspect_ratio (16:9 | 9:16), duration: "3s".."15s", resolution
// (360p | 720p | 1080p | 4k) }, background: true, store: true }` answers `{ id, status:
// in_progress }`; GET /v1beta/interactions/{id} returns the video inline (base64) in the
// `model_output` step's `{ type: video, mime_type, data }` once `status` is `completed`;
// `failed` carries `errors[{ code, message }]`; POST /v1beta/interactions/{id}/cancel cancels.
// Speech: `{ model, input: [{ type: user_input, content: [{ type: text, text }] }],
// response_format: { type: audio }, generation_config: { speech_config: [{ voice }] } }` answers
// at once with `{ type: audio, data }` (WAV, 24 kHz, by default). The "generation blocked" codes
// (safety, prohibited_content, …) are ContentPolicyError.

import { Buffer } from 'node:buffer';
import {
  ContentPolicyError,
  InvalidRequestError,
  InvalidResponseError,
  type LlmError,
  QuotaError,
  RateLimitError,
  ServerError,
} from '../errors.js';
import { requestJson } from '../http.js';
import { DEFAULT_RETRY, meteredCall, systemClock } from '../metered.js';
import { createJobVideoModel, type JobDriver, type JobStatus } from '../media/jobs.js';
import { DEFAULT_MAX_BYTES, type RawOutput } from '../media/download.js';
import { speechCost } from '../pricing.js';
import type {
  SpeechGenerator,
  SpeechRequest,
  SpeechResult,
  VideoGenerator,
  VideoRequest,
} from '../types.js';
import {
  type AdapterOptions,
  defaultFetch,
  isObject,
  jobModelOptions,
  trimSlash,
} from './common.js';
import { GOOGLE_BASE_URL } from './google.js';

/** Interactions error codes that mean a policy refusal (docs: "Generation blocked codes"). */
export const GOOGLE_BLOCKED = new Set([
  'safety',
  'recitation',
  'language',
  'prohibited_content',
  'spii',
  'blocklist',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
  'image_other',
  'content_blocked',
]);

const VIDEO_ASPECTS = new Set(['16:9', '9:16']);
const VIDEO_RESOLUTIONS = new Set(['360p', '720p', '1080p', '4k']);

export interface GoogleVideoOptions extends AdapterOptions {
  pollIntervalMs?: number;
}

function interactionsUrl(options: AdapterOptions): string {
  return `${trimSlash(options.baseURL ?? GOOGLE_BASE_URL)}/v1beta/interactions`;
}

/** Maps an interaction's `errors[]` code to the error types the rest of the package knows. */
export function interactionError(errors: unknown): LlmError {
  const first = Array.isArray(errors) ? errors.find(isObject) : undefined;
  const rawCode = first && typeof first.code === 'string' ? first.code : '';
  // `code` may be a URI; its last segment is the code.
  const code = rawCode.split(/[/#]/).pop()?.toLowerCase() ?? '';
  const message = `google: interaction failed${code ? ` (${code})` : ''}: ${
    first && typeof first.message === 'string' ? first.message : 'no message'
  }`;
  const base = { provider: 'google' as const };
  if (GOOGLE_BLOCKED.has(code)) return new ContentPolicyError(message, base);
  if (code === 'quota_exceeded' || code === 'payment_required')
    return new QuotaError(message, base);
  if (['rate_limit_exceeded', 'too_many_requests', 'resource_exhausted'].includes(code)) {
    return new RateLimitError(message, base);
  }
  if (code === 'invalid_request' || code === 'invalid_argument')
    return new InvalidRequestError(message, base);
  return new ServerError(message, { ...base, retryable: false });
}

/** The media parts of type `kind` in the interaction's model_output steps. */
export function interactionMedia(
  raw: Record<string, unknown>,
  kind: 'video' | 'audio',
): RawOutput[] {
  const steps = Array.isArray(raw.steps) ? raw.steps.filter(isObject) : [];
  const out: RawOutput[] = [];
  for (const step of steps) {
    if (step.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const part of step.content) {
      if (!isObject(part) || part.type !== kind) continue;
      const mimeType = typeof part.mime_type === 'string' ? part.mime_type : undefined;
      if (typeof part.data === 'string')
        out.push({ data: part.data, ...(mimeType ? { mimeType } : {}) });
      else if (typeof part.uri === 'string')
        out.push({ url: part.uri, ...(mimeType ? { mimeType } : {}) });
    }
  }
  return out;
}

function googleVideoDriver(options: GoogleVideoOptions): JobDriver<VideoRequest> {
  if (!options.apiKey) throw new Error('google: an API key is required');
  const headers = { 'x-goog-api-key': options.apiKey };
  const url = interactionsUrl(options);
  const fetch = options.fetch ?? defaultFetch;
  const call = (method: 'GET' | 'POST', target: string, signal: AbortSignal, body?: unknown) =>
    requestJson({
      provider: 'google',
      method,
      url: target,
      headers,
      ...(body === undefined ? {} : { body }),
      fetch,
      signal,
      contentPolicy: GOOGLE_BLOCKED,
    });

  const toStatus = (raw: unknown): JobStatus => {
    if (!isObject(raw)) {
      throw new InvalidResponseError('google: interaction is not an object', {
        provider: 'google',
      });
    }
    switch (raw.status) {
      case 'in_progress':
        return { status: 'pending' };
      case 'completed': {
        const outputs = interactionMedia(raw, 'video').map((o) => ({
          mimeType: 'video/mp4',
          ...o,
        }));
        if (outputs.length === 0) {
          return {
            status: 'failed',
            error: new InvalidResponseError('google: the interaction completed without a video', {
              provider: 'google',
            }),
          };
        }
        return { status: 'done', outputs };
      }
      case 'failed':
        return { status: 'failed', error: interactionError(raw.errors) };
      default:
        // cancelled, incomplete, requires_action…: none of them will produce the video.
        return {
          status: 'failed',
          error: new ServerError(`google: interaction ended as ${String(raw.status)}`, {
            provider: 'google',
            retryable: false,
          }),
        };
    }
  };

  return {
    provider: 'google',
    model: options.model,
    pollIntervalMs: options.pollIntervalMs ?? 5000,
    // Videos come back inline; a URI result is not followed.
    download: { allowedHosts: [] },

    validate(request) {
      const fail = (why: string) => {
        throw new InvalidRequestError(`google: ${why}`, { provider: 'google' });
      };
      if (!VIDEO_ASPECTS.has(request.aspectRatio))
        fail(`aspect ratio must be 16:9 or 9:16, not ${request.aspectRatio}`);
      const d = request.durationSeconds;
      if (!Number.isInteger(d) || d < 3 || d > 15)
        fail('duration must be a whole number of seconds from 3 to 15');
      if (request.resolution !== undefined && !VIDEO_RESOLUTIONS.has(request.resolution)) {
        fail(`resolution must be 360p, 720p, 1080p or 4k, not ${request.resolution}`);
      }
      if ((request.referenceImages?.length ?? 0) > 6) fail('at most 6 reference images');
    },

    async submit(request, signal) {
      const refs = request.referenceImages ?? [];
      const input =
        refs.length === 0
          ? request.prompt
          : [
              ...refs.map((r) => ({ type: 'image', data: r.data, mime_type: r.mimeType })),
              { type: 'text', text: request.prompt },
            ];
      const raw = await call('POST', url, signal, {
        model: options.model,
        input,
        response_format: {
          type: 'video',
          aspect_ratio: request.aspectRatio,
          duration: `${request.durationSeconds}s`,
          ...(request.resolution ? { resolution: request.resolution } : {}),
        },
        background: true,
        store: true,
      });
      if (!isObject(raw) || typeof raw.id !== 'string') {
        throw new InvalidResponseError('google: the interaction has no id', { provider: 'google' });
      }
      const status = toStatus(raw);
      return { jobId: raw.id, ...(status.status !== 'pending' ? { status } : {}) };
    },

    async status(job, signal) {
      return toStatus(await call('GET', `${url}/${encodeURIComponent(job.jobId)}`, signal));
    },

    async cancel(job, signal) {
      await call('POST', `${url}/${encodeURIComponent(job.jobId)}/cancel`, signal);
    },
  };
}

export function createGoogleVideoModel(options: GoogleVideoOptions): VideoGenerator {
  return createJobVideoModel(googleVideoDriver(options), jobModelOptions(options));
}

const SPEECH_FORMATS = new Set(['audio/mp3', 'audio/ogg_opus', 'audio/l16', 'audio/wav']);

export function createGoogleSpeechModel(options: AdapterOptions): SpeechGenerator {
  if (!options.apiKey) throw new Error('google: an API key is required');
  const apiKey = options.apiKey;
  const url = interactionsUrl(options);
  const fetch = options.fetch ?? defaultFetch;
  const cost = speechCost(options.price);
  return {
    provider: 'google',
    model: options.model,
    async generate(request: SpeechRequest): Promise<SpeechResult> {
      const mime =
        request.format && SPEECH_FORMATS.has(request.format) ? request.format : undefined;
      const { result, usd } = await meteredCall({
        provider: 'google',
        model: options.model,
        step: options.step,
        budget: options.budget,
        estimateUsd: cost.estimateCost(request),
        deadlineMs: request.deadlineMs,
        retry: options.retry ?? DEFAULT_RETRY,
        clock: options.clock ?? systemClock,
        attempt: async (signal) => {
          const raw = await requestJson({
            provider: 'google',
            method: 'POST',
            url,
            headers: { 'x-goog-api-key': apiKey },
            body: {
              model: options.model,
              input: [{ type: 'user_input', content: [{ type: 'text', text: request.text }] }],
              response_format: { type: 'audio', ...(mime ? { mime_type: mime } : {}) },
              generation_config: { speech_config: [{ voice: request.voice }] },
            },
            fetch,
            signal,
            contentPolicy: GOOGLE_BLOCKED,
          });
          if (!isObject(raw)) {
            throw new InvalidResponseError('google: response is not an object', {
              provider: 'google',
            });
          }
          if (raw.status === 'failed') throw interactionError(raw.errors);
          const audio = interactionMedia(raw, 'audio').at(-1);
          if (!audio?.data) {
            throw new InvalidResponseError('google: no audio in the response', {
              provider: 'google',
            });
          }
          const bytes = Buffer.from(audio.data, 'base64');
          if (bytes.byteLength > DEFAULT_MAX_BYTES.audio) {
            throw new InvalidResponseError('google: audio over the size cap', {
              provider: 'google',
            });
          }
          const mimeType = audio.mimeType ?? mime ?? 'audio/wav';
          const durationSeconds = mimeType === 'audio/wav' ? wavDuration(bytes) : undefined;
          return {
            mimeType,
            data: audio.data,
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          };
        },
        costOf: (audio) => ({
          units: request.text.length,
          unit: 'characters',
          usd: cost.actualCost({
            characters: request.text.length,
            ...(audio.durationSeconds !== undefined
              ? { durationSeconds: audio.durationSeconds }
              : {}),
          }),
        }),
      });
      return {
        kind: 'generated',
        audio: result,
        model: options.model,
        costUsd: usd,
        label: { aiGenerated: true, provider: 'google', model: options.model },
      };
    },
  };
}

/** Seconds of audio in a PCM WAV file, from its header; undefined when it is not one. */
export function wavDuration(bytes: Uint8Array): number | undefined {
  if (bytes.byteLength < 44) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  let offset = 12;
  let byteRate: number | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ' && offset + 16 <= bytes.byteLength)
      byteRate = view.getUint32(offset + 16, true);
    if (id === 'data') {
      if (!byteRate) return undefined;
      // Streamed WAVs may declare 0 or 0xFFFFFFFF; use what is actually there.
      const available = bytes.byteLength - (offset + 8);
      const length = size === 0 || size > available ? available : size;
      return length / byteRate;
    }
    offset += 8 + size + (size % 2);
  }
  return undefined;
}
