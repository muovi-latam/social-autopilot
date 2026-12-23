// Google Gemini API adapters: text with function calling, and image generation through the
// Gemini image models (generateContent with an IMAGE response modality). Plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - generateContent request:   https://aistudio.google.com/api-reference/generate-content/generate-content
// - Content and response types: https://aistudio.google.com/api-reference/generate-content
// - Auth header and tools:     https://aistudio.google.com/docs/function-calling
// - Image models:              https://aistudio.google.com/docs/image-generation
// - Imagen is shut down:       https://aistudio.google.com/docs/imagen
// - Errors and retries:        https://aistudio.google.com/docs/troubleshooting
//                              https://aistudio.google.com/docs/api-errors
// - Prices:                    https://aistudio.google.com/docs/pricing
//
// POST {baseURL}/v1beta/models/{model}:generateContent with `x-goog-api-key`. Tools go in
// `tools[].functionDeclarations` ({ name, description, parametersJsonSchema });
// `toolConfig.functionCallingConfig.mode` is AUTO, ANY, NONE or VALIDATED, with
// `allowedFunctionNames` for ANY. Response parts carry `text`, `functionCall { name, args, id }`
// or `inlineData { mimeType, data }`; usage is in `usageMetadata` (promptTokenCount,
// candidatesTokenCount, thoughtsTokenCount, toolUsePromptTokenCount). Imagen is shut down on the
// Gemini API, so images use the Gemini image models. Retry 408, 429 and 5xx; not other 4xx.

import { InvalidResponseError } from '../errors.js';
import { postJson } from '../http.js';
import { DEFAULT_RETRY, meteredCall, systemClock } from '../metered.js';
import { DEFAULT_IMAGE_RESOLUTION, imageCost } from '../pricing.js';
import type {
  ImageGenerator,
  ImageInput,
  ImageRequest,
  ImageResult,
  Message,
  StopReason,
  TextModel,
  TextRequest,
  ToolCall,
  ToolChoice,
  Usage,
} from '../types.js';
import {
  type AdapterOptions,
  defaultFetch,
  isObject,
  meteredText,
  num,
  type ParsedText,
  parseToolArguments,
  trimSlash,
} from './common.js';

export const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com';

function endpoint(options: AdapterOptions): string {
  const base = trimSlash(options.baseURL ?? GOOGLE_BASE_URL);
  return `${base}/v1beta/models/${encodeURIComponent(options.model)}:generateContent`;
}

function requireKey(options: AdapterOptions): string {
  if (!options.apiKey) throw new Error('google: an API key is required');
  return options.apiKey;
}

export function createGoogleTextModel(options: AdapterOptions): TextModel {
  const apiKey = requireKey(options);
  const url = endpoint(options);
  const fetch = options.fetch ?? defaultFetch;
  return {
    provider: 'google',
    model: options.model,
    generate: (request) =>
      meteredText('google', options, request, async (signal) =>
        parseTextResponse(
          await postJson({
            provider: 'google',
            url,
            headers: { 'x-goog-api-key': apiKey },
            body: buildTextBody(request),
            fetch,
            signal,
          }),
          options.model,
        ),
      ),
  };
}

export function buildTextBody(request: TextRequest): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = { maxOutputTokens: request.maxTokens };
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: toContents(request.messages),
    generationConfig,
  };
  if (request.tools && request.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parametersJsonSchema: tool.inputSchema,
        })),
      },
    ];
    if (request.toolChoice) {
      body.toolConfig = { functionCallingConfig: toCallingConfig(request.toolChoice) };
    }
  }
  return body;
}

function toCallingConfig(choice: ToolChoice): Record<string, unknown> {
  if (typeof choice === 'object') return { mode: 'ANY', allowedFunctionNames: [choice.name] };
  return { mode: choice === 'required' ? 'ANY' : choice === 'none' ? 'NONE' : 'AUTO' };
}

type Content = { role: 'user' | 'model'; parts: Record<string, unknown>[] };

/** Tool results go back as `functionResponse` parts in a user turn; consecutive ones share it. */
function toContents(messages: Message[]): Content[] {
  const out: Content[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      const part = {
        functionResponse: {
          id: message.toolCallId,
          name: message.name,
          response: { result: message.content },
        },
      };
      const last = out.at(-1);
      if (last && last.role === 'user' && last.parts.every((p) => 'functionResponse' in p)) {
        last.parts.push(part);
      } else {
        out.push({ role: 'user', parts: [part] });
      }
    } else if (message.role === 'user') {
      out.push({ role: 'user', parts: [{ text: message.content }] });
    } else {
      const parts: Record<string, unknown>[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        parts.push({ functionCall: { id: call.id, name: call.name, args: call.input } });
      }
      out.push({ role: 'model', parts });
    }
  }
  return out;
}

const FILTERED = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

function stopReasonOf(reason: string | null, hasToolCalls: boolean): StopReason {
  if (hasToolCalls) return 'tool_use';
  if (reason === 'STOP') return 'end';
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  if (reason && FILTERED.has(reason)) return 'filtered';
  return 'other';
}

function usageOf(raw: Record<string, unknown>): Usage {
  const meta = isObject(raw.usageMetadata) ? raw.usageMetadata : {};
  return {
    inputTokens: num(meta.promptTokenCount) + num(meta.toolUsePromptTokenCount),
    // Thinking tokens are billed as output.
    outputTokens: num(meta.candidatesTokenCount) + num(meta.thoughtsTokenCount),
  };
}

function firstCandidate(raw: Record<string, unknown>): {
  parts: Record<string, unknown>[];
  finishReason: string | null;
} {
  const candidates = Array.isArray(raw.candidates) ? (raw.candidates as unknown[]) : [];
  const first = candidates[0];
  if (!isObject(first)) {
    // No candidates: the prompt itself was blocked (promptFeedback.blockReason).
    const feedback = isObject(raw.promptFeedback) ? raw.promptFeedback : {};
    return {
      parts: [],
      finishReason: typeof feedback.blockReason === 'string' ? 'SAFETY' : null,
    };
  }
  const content = isObject(first.content) ? first.content : {};
  const parts = Array.isArray(content.parts) ? (content.parts as unknown[]).filter(isObject) : [];
  return {
    parts,
    finishReason: typeof first.finishReason === 'string' ? first.finishReason : null,
  };
}

export function parseTextResponse(raw: unknown, configuredModel: string): ParsedText {
  if (!isObject(raw)) {
    throw new InvalidResponseError('google: response is not an object', { provider: 'google' });
  }
  const usage = usageOf(raw);
  const { parts, finishReason } = firstCandidate(raw);
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const part of parts) {
    if (typeof part.text === 'string' && part.thought !== true) texts.push(part.text);
    if (isObject(part.functionCall)) {
      const call = part.functionCall;
      toolCalls.push({
        id: typeof call.id === 'string' ? call.id : `call_${toolCalls.length}`,
        name: String(call.name),
        input: parseToolArguments('google', call.args, usage),
      });
    }
  }
  return {
    ...(texts.length > 0 ? { text: texts.join('') } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage,
    model: typeof raw.modelVersion === 'string' ? raw.modelVersion : configuredModel,
    stopReason: stopReasonOf(finishReason, toolCalls.length > 0),
    providerStopReason: finishReason,
  };
}

/**
 * Image generation with a Gemini image model. Each of the `n` images is its own call, reserved
 * and settled on its own (under the `render` cost step), so a failure part-way leaves the images
 * already made correctly paid for. The call then throws; earlier images are not returned.
 */
export function createGoogleImageModel(options: AdapterOptions): ImageGenerator {
  const apiKey = requireKey(options);
  const url = endpoint(options);
  const fetch = options.fetch ?? defaultFetch;
  const clock = options.clock ?? systemClock;
  const cost = imageCost(options.price);

  return {
    provider: 'google',
    model: options.model,
    async generate(request: ImageRequest): Promise<ImageResult> {
      const resolution = request.size.resolution ?? DEFAULT_IMAGE_RESOLUTION;
      const deadlineAt = clock.now() + request.deadlineMs;
      const images: ImageInput[] = [];
      const texts: string[] = [];
      let model = options.model;
      let total = 0;

      for (let i = 0; i < request.n; i++) {
        const { result, usd } = await meteredCall({
          provider: 'google',
          model: options.model,
          step: options.step,
          budget: options.budget,
          estimateUsd: cost.estimateCost({ ...request, n: 1 }),
          deadlineMs: Math.max(0, deadlineAt - clock.now()),
          retry: options.retry ?? DEFAULT_RETRY,
          clock,
          attempt: async (signal) =>
            parseImageResponse(
              await postJson({
                provider: 'google',
                url,
                headers: { 'x-goog-api-key': apiKey },
                body: buildImageBody(request),
                fetch,
                signal,
              }),
              options.model,
            ),
          costOf: (r) => ({
            units: r.images.length,
            unit: 'images',
            usd: cost.actualCost({ images: r.images.length, resolution }),
          }),
        });
        images.push(...result.images);
        if (result.text) texts.push(result.text);
        model = result.model;
        total += usd;
      }

      return {
        kind: 'generated',
        images,
        ...(texts.length > 0 ? { text: texts.join('\n') } : {}),
        model,
        costUsd: total,
        label: { aiGenerated: true, provider: 'google', model },
      };
    },
  };
}

export function buildImageBody(request: ImageRequest): Record<string, unknown> {
  const parts: Record<string, unknown>[] = [{ text: request.prompt }];
  for (const ref of request.referenceImages ?? []) {
    parts.push({ inlineData: { mimeType: ref.mimeType, data: ref.data } });
  }
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: {
        aspectRatio: request.size.aspectRatio,
        imageSize: request.size.resolution ?? DEFAULT_IMAGE_RESOLUTION,
      },
    },
  };
}

export function parseImageResponse(
  raw: unknown,
  configuredModel: string,
): { images: ImageInput[]; text?: string; model: string } {
  if (!isObject(raw)) {
    throw new InvalidResponseError('google: response is not an object', { provider: 'google' });
  }
  const { parts, finishReason } = firstCandidate(raw);
  const images: ImageInput[] = [];
  const texts: string[] = [];
  for (const part of parts) {
    const inline = isObject(part.inlineData) ? part.inlineData : undefined;
    if (inline && typeof inline.data === 'string' && typeof inline.mimeType === 'string') {
      images.push({ mimeType: inline.mimeType, data: inline.data });
    } else if (typeof part.text === 'string' && part.thought !== true) {
      texts.push(part.text);
    }
  }
  if (images.length === 0) {
    throw new InvalidResponseError(
      `google: no image in the response (finishReason ${finishReason ?? 'none'})`,
      { provider: 'google' },
    );
  }
  return {
    images,
    ...(texts.length > 0 ? { text: texts.join('') } : {}),
    model: typeof raw.modelVersion === 'string' ? raw.modelVersion : configuredModel,
  };
}
