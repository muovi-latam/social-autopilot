// OpenAI Image API: GPT Image generation. Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - Endpoint and fields: https://developers.openai.com/api/reference/resources/images/methods/generate
// - Guide, sizes, quality, refusals, per-image cost:
//                        https://developers.openai.com/api/docs/guides/image-generation
// - Prices:              https://developers.openai.com/api/docs/pricing
//
// POST {baseURL}/v1/images/generations with `Authorization: Bearer`. Body `{ model, prompt, n,
// size, quality, output_format }`; sizes 1024x1024, 1536x1024, 1024x1536; quality low, medium,
// high (plus xhigh, max on 2.5 and 2.6). GPT image models always answer base64 in
// `data[].b64_json`, with `size`, `quality`, `output_format` and `usage { input_tokens,
// output_tokens, input_tokens_details { text_tokens, image_tokens } }`. A refused prompt or
// image is an error with `code: moderation_blocked` (type `image_generation_user_error`):
// ContentPolicyError, never retried. This endpoint takes no input images (that is /images/edits),
// so reference images are refused.

import { Buffer } from 'node:buffer';
import { InvalidRequestError, InvalidResponseError } from '../errors.js';
import { postJson } from '../http.js';
import { DEFAULT_RETRY, meteredCall, systemClock } from '../metered.js';
import { imageCost } from '../pricing.js';
import type { GeneratedMedia, ImageGenerator, ImageRequest, ImageResult } from '../types.js';
import { DEFAULT_MAX_BYTES } from '../media/download.js';
import { type AdapterOptions, defaultFetch, isObject, num, trimSlash } from './common.js';

export const OPENAI_BASE_URL = 'https://api.openai.com';

export const OPENAI_IMAGE_QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type OpenAIImageQuality = (typeof OPENAI_IMAGE_QUALITIES)[number];

export interface OpenAIImageOptions extends AdapterOptions {
  /** Default `medium`. Also picks the per-image estimate. */
  quality?: OpenAIImageQuality;
}

const CONTENT_POLICY = new Set(['moderation_blocked']);

/** The documented size closest to the aspect ratio: square, portrait or landscape. */
export function openaiSize(aspectRatio: string): '1024x1024' | '1024x1536' | '1536x1024' {
  const [w, h] = aspectRatio.split(':').map(Number);
  if (!w || !h || !Number.isFinite(w / h)) return '1024x1024';
  const ratio = w / h;
  if (ratio > 1.15) return '1536x1024';
  if (ratio < 0.87) return '1024x1536';
  return '1024x1024';
}

export function createOpenAIImageModel(options: OpenAIImageOptions): ImageGenerator {
  if (!options.apiKey) throw new Error('openai: an API key is required');
  const apiKey = options.apiKey;
  const url = `${trimSlash(options.baseURL ?? OPENAI_BASE_URL)}/v1/images/generations`;
  const fetch = options.fetch ?? defaultFetch;
  const clock = options.clock ?? systemClock;
  const cost = imageCost(options.price);
  const quality = options.quality ?? 'medium';

  return {
    provider: 'openai',
    model: options.model,
    async generate(request: ImageRequest): Promise<ImageResult> {
      if (request.referenceImages?.length) {
        throw new InvalidRequestError(
          'openai: reference images need the image edits endpoint, which this adapter does not use',
          { provider: 'openai' },
        );
      }
      const size = openaiSize(request.size.aspectRatio);
      const tier = `${quality}/${size}`;
      const deadlineAt = clock.now() + request.deadlineMs;
      const images: GeneratedMedia[] = [];
      let total = 0;
      for (let i = 0; i < request.n; i++) {
        const { result, usd } = await meteredCall({
          provider: 'openai',
          model: options.model,
          step: options.step,
          budget: options.budget,
          estimateUsd: cost.estimateCost({ ...request, n: 1 }, tier),
          deadlineMs: Math.max(0, deadlineAt - clock.now()),
          retry: options.retry ?? DEFAULT_RETRY,
          clock,
          attempt: async (signal) =>
            parseOpenAIImageResponse(
              await postJson({
                provider: 'openai',
                url,
                headers: { authorization: `Bearer ${apiKey}` },
                body: { model: options.model, prompt: request.prompt, n: 1, size, quality },
                fetch,
                signal,
                contentPolicy: CONTENT_POLICY,
              }),
            ),
          costOf: (r) => ({
            units: r.images.length,
            unit: 'images',
            usd: cost.actualCost({
              images: r.images.length,
              tier,
              ...(r.tokens ? { tokens: r.tokens } : {}),
            }),
          }),
        });
        images.push(...result.images);
        total += usd;
      }
      return {
        kind: 'generated',
        images,
        model: options.model,
        costUsd: total,
        label: { aiGenerated: true, provider: 'openai', model: options.model },
      };
    },
  };
}

export function parseOpenAIImageResponse(raw: unknown): {
  images: GeneratedMedia[];
  tokens?: { textInput: number; imageInput: number; output: number };
} {
  if (!isObject(raw) || !Array.isArray(raw.data)) {
    throw new InvalidResponseError('openai: response has no data array', { provider: 'openai' });
  }
  const format = typeof raw.output_format === 'string' ? raw.output_format : 'png';
  const mimeType =
    format === 'svg' ? 'image/svg+xml' : `image/${format === 'jpg' ? 'jpeg' : format}`;
  const [width, height] =
    typeof raw.size === 'string' ? raw.size.split('x').map(Number) : [undefined, undefined];
  const images: GeneratedMedia[] = [];
  for (const item of raw.data) {
    if (!isObject(item) || typeof item.b64_json !== 'string') continue;
    if (Buffer.byteLength(item.b64_json, 'base64') > DEFAULT_MAX_BYTES.image) {
      throw new InvalidResponseError('openai: image over the size cap', { provider: 'openai' });
    }
    images.push({
      mimeType,
      data: item.b64_json,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  }
  if (images.length === 0) {
    throw new InvalidResponseError('openai: no image in the response', { provider: 'openai' });
  }
  const usage = isObject(raw.usage) ? raw.usage : undefined;
  if (!usage) return { images };
  const details = isObject(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const imageInput = num(details.image_tokens);
  const textInput =
    details.text_tokens !== undefined
      ? num(details.text_tokens)
      : num(usage.input_tokens) - imageInput;
  return { images, tokens: { textInput, imageInput, output: num(usage.output_tokens) } };
}
