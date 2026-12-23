// Shared pieces of the aggregator adapters (fal.ai, Replicate): the model is a config value, so
// its input schema is too. A step names fixed `params`, which request fields carry the prompt,
// aspect ratio, duration and first-frame image, and where the result is when it is not in the
// provider's usual place.

import { Buffer } from 'node:buffer';
import { InvalidRequestError } from '../errors.js';
import type { RawOutput } from '../media/download.js';
import { getPath, parsePath } from '../media/path.js';
import type { ImageInput, ImageRequest, Provider, VideoRequest } from '../types.js';
import { type AdapterOptions, isObject } from './common.js';

export interface AggregatorOptions extends AdapterOptions {
  /** Fixed input fields sent with every request (model-specific: sizes, steps, formats…). */
  params?: Record<string, unknown>;
  /** Input field for the prompt. Default `prompt`. */
  promptField?: string;
  /** Input field for the aspect ratio (`16:9`…), or false to leave it out. Default `aspect_ratio`. */
  aspectRatioField?: string | false;
  /** Video: input field for the duration in seconds, or false. Default `duration`. */
  durationField?: string | false;
  /** Video: send the duration as a string (`"5"`), as some models want. */
  durationAsString?: boolean;
  /** Input field for the first reference image, sent as a data URL. Unset: reference images are refused. */
  imageField?: string;
  /** Path to the output in the result, when it is not in the provider's usual place. */
  resultPath?: string;
  /** Extra hosts generated files may be downloaded from (`cdn.example.com`, `*.example.com`). */
  downloadHosts?: string[];
  pollIntervalMs?: number;
}

export function dataUrl(image: ImageInput): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

/** The model input for a request: fixed params, then the mapped request fields. */
export function buildInput(
  provider: Provider,
  options: AggregatorOptions,
  request: ImageRequest | VideoRequest,
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...options.params };
  input[options.promptField ?? 'prompt'] = request.prompt;
  const aspectField = options.aspectRatioField ?? 'aspect_ratio';
  const aspect = 'size' in request ? request.size.aspectRatio : request.aspectRatio;
  if (aspectField !== false) input[aspectField] = aspect;
  if ('durationSeconds' in request) {
    const durationField = options.durationField ?? 'duration';
    if (durationField !== false) {
      input[durationField] = options.durationAsString
        ? String(request.durationSeconds)
        : request.durationSeconds;
    }
  }
  const first = request.referenceImages?.[0];
  if (first) {
    if (!options.imageField) {
      throw new InvalidRequestError(
        `${provider}: reference images were given but no imageField is configured for ${options.model}`,
        { provider },
      );
    }
    input[options.imageField] = dataUrl(first);
  }
  return input;
}

/**
 * Turns whatever the result holds into outputs: a URL string, an array of them, a file object
 * (`{ url, content_type, width, height }`) or an array of file objects.
 */
export function outputsFrom(value: unknown): RawOutput[] {
  if (typeof value === 'string') return [{ url: value }];
  if (Array.isArray(value)) return value.flatMap(outputsFrom);
  if (isObject(value)) {
    const url = typeof value.url === 'string' ? value.url : undefined;
    if (!url) return [];
    const mimeType =
      typeof value.content_type === 'string'
        ? value.content_type
        : typeof value.mime_type === 'string'
          ? value.mime_type
          : undefined;
    return [
      {
        url,
        ...(mimeType ? { mimeType } : {}),
        ...(typeof value.width === 'number' ? { width: value.width } : {}),
        ...(typeof value.height === 'number' ? { height: value.height } : {}),
        ...(typeof value.duration === 'number' ? { durationSeconds: value.duration } : {}),
      },
    ];
  }
  return [];
}

/** Outputs at the configured path, or at the provider's usual places. */
export function extractOutputs(
  result: unknown,
  resultPath: string | undefined,
  defaults: string[],
): RawOutput[] {
  const paths = resultPath ? [resultPath] : defaults;
  for (const path of paths) {
    const outputs = outputsFrom(getPath(result, parsePath(path)));
    if (outputs.length > 0) return outputs;
  }
  return [];
}

export const base64Bytes = (data: string) => Buffer.byteLength(data, 'base64');
