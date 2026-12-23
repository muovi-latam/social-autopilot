// ElevenLabs text to speech. Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - Create speech: https://elevenlabs.io/docs/api-reference/text-to-speech/convert
// - Errors:        https://elevenlabs.io/docs/developers/resources/errors
// - Models:        https://elevenlabs.io/docs/overview/models
// - Prices:        https://elevenlabs.io/pricing/api (same dollar price on every plan)
//
// POST {baseURL}/v1/text-to-speech/{voice_id}?output_format=mp3_44100_128 with `xi-api-key` and
// `{ text, model_id }`; the answer is the audio file. Errors carry `detail { type, code, message }`
// (429 `rate_limit_error`, 402 `payment_required`). ElevenLabs bills characters, so the cost is
// the text's length at the model's price per 1,000 characters. The docs list no content-policy
// error code for text to speech, so none is mapped.

import { Buffer } from 'node:buffer';
import { requestBytes } from '../http.js';
import { DEFAULT_RETRY, meteredCall, systemClock } from '../metered.js';
import { DEFAULT_MAX_BYTES } from '../media/download.js';
import { speechCost } from '../pricing.js';
import type { SpeechGenerator, SpeechRequest, SpeechResult } from '../types.js';
import { type AdapterOptions, defaultFetch, trimSlash } from './common.js';
import { InvalidResponseError } from '../errors.js';

export const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io';

export interface ElevenLabsOptions extends AdapterOptions {
  /** `codec_samplerate_bitrate`, e.g. `mp3_44100_128` (default). Overrides `request.format`. */
  outputFormat?: string;
}

const FORMATS: Record<string, string> = {
  'audio/mpeg': 'mp3_44100_128',
  'audio/mp3': 'mp3_44100_128',
  'audio/opus': 'opus_48000_128',
  'audio/ogg': 'opus_48000_128',
  'audio/wav': 'wav_44100',
};

export function createElevenLabsSpeechModel(options: ElevenLabsOptions): SpeechGenerator {
  if (!options.apiKey) throw new Error('elevenlabs: an API key is required');
  const apiKey = options.apiKey;
  const base = trimSlash(options.baseURL ?? ELEVENLABS_BASE_URL);
  const fetch = options.fetch ?? defaultFetch;
  const cost = speechCost(options.price);
  return {
    provider: 'elevenlabs',
    model: options.model,
    async generate(request: SpeechRequest): Promise<SpeechResult> {
      const format =
        options.outputFormat ??
        (request.format ? FORMATS[request.format] : undefined) ??
        'mp3_44100_128';
      const url =
        `${base}/v1/text-to-speech/${encodeURIComponent(request.voice)}` +
        `?output_format=${encodeURIComponent(format)}`;
      const { result, usd } = await meteredCall({
        provider: 'elevenlabs',
        model: options.model,
        step: options.step,
        budget: options.budget,
        estimateUsd: cost.estimateCost(request),
        deadlineMs: request.deadlineMs,
        retry: options.retry ?? DEFAULT_RETRY,
        clock: options.clock ?? systemClock,
        attempt: async (signal) => {
          const { bytes, contentType } = await requestBytes({
            provider: 'elevenlabs',
            method: 'POST',
            url,
            headers: { 'xi-api-key': apiKey },
            body: { text: request.text, model_id: options.model },
            fetch,
            signal,
            maxBytes: DEFAULT_MAX_BYTES.audio,
          });
          const mimeType = (contentType ?? '').split(';')[0]?.trim() || mimeOf(format);
          if (!mimeType.startsWith('audio/') || bytes.byteLength === 0) {
            throw new InvalidResponseError(
              `elevenlabs: expected audio, got ${mimeType || 'nothing'}`,
              {
                provider: 'elevenlabs',
              },
            );
          }
          return { mimeType, data: Buffer.from(bytes).toString('base64') };
        },
        costOf: () => ({
          units: request.text.length,
          unit: 'characters',
          usd: cost.actualCost({ characters: request.text.length }),
        }),
      });
      return {
        kind: 'generated',
        audio: result,
        model: options.model,
        costUsd: usd,
        label: { aiGenerated: true, provider: 'elevenlabs', model: options.model },
      };
    },
  };
}

function mimeOf(format: string): string {
  if (format.startsWith('mp3')) return 'audio/mpeg';
  if (format.startsWith('opus')) return 'audio/ogg';
  if (format.startsWith('wav')) return 'audio/wav';
  return 'audio/basic';
}
