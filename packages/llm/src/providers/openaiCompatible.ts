// OpenAI-compatible Chat Completions adapter (text with tools), plain fetch, no SDK. The base URL
// is configurable, so the same adapter serves OpenAI, OpenRouter, Ollama and other local or
// hosted servers that implement POST {baseURL}/chat/completions.
//
// Docs (checked 2026-12-23):
// - Chat Completions: https://developers.openai.com/api/reference/resources/chat
// - Errors:           https://developers.openai.com/api/docs/guides/error-codes
// - Prices:           https://developers.openai.com/api/docs/pricing
//
// `Authorization: Bearer <key>` (left out when no key is configured, e.g. a local Ollama). Tools
// are `{ type: 'function', function: { name, description, parameters } }`; `tool_choice` is
// none, auto, required or `{ type: 'function', function: { name } }`. The response's
// `choices[0].message` has `content` (null with tool calls) and `tool_calls[]` whose
// `function.arguments` is a JSON *string*. `finish_reason`: stop, length, tool_calls,
// content_filter. Usage: prompt_tokens, completion_tokens (reasoning included). Errors are
// `{ error: { message, type, param, code } }`; honour `retry-after-ms`/`retry-after` and
// `x-should-retry: false`; a 429 with code `insufficient_quota` is not retryable.
// `max_completion_tokens` replaces the deprecated `max_tokens`; servers that only know
// `max_tokens` (some local ones) can be configured with `maxTokensField: max_tokens`.

import { InvalidResponseError } from '../errors.js';
import { postJson } from '../http.js';
import type {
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

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export type MaxTokensField = 'max_completion_tokens' | 'max_tokens';

export interface OpenAICompatibleOptions extends AdapterOptions {
  maxTokensField?: MaxTokensField;
}

export function createOpenAICompatibleTextModel(options: OpenAICompatibleOptions): TextModel {
  const url = `${trimSlash(options.baseURL ?? OPENAI_BASE_URL)}/chat/completions`;
  const fetch = options.fetch ?? defaultFetch;
  const headers: Record<string, string> = options.apiKey
    ? { authorization: `Bearer ${options.apiKey}` }
    : {};
  const field = options.maxTokensField ?? 'max_completion_tokens';

  return {
    provider: 'openai-compatible',
    model: options.model,
    generate: (request) =>
      meteredText('openai-compatible', options, request, async (signal) =>
        parseResponse(
          await postJson({
            provider: 'openai-compatible',
            url,
            headers,
            body: buildBody(options.model, request, field),
            fetch,
            signal,
          }),
          options.model,
        ),
      ),
  };
}

export function buildBody(
  model: string,
  request: TextRequest,
  maxTokensField: MaxTokensField = 'max_completion_tokens',
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: 'system', content: request.system }, ...toMessages(request.messages)],
    [maxTokensField]: request.maxTokens,
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    }));
    if (request.toolChoice) body.tool_choice = toToolChoice(request.toolChoice);
  }
  return body;
}

function toToolChoice(choice: ToolChoice): unknown {
  if (typeof choice === 'object') return { type: 'function', function: { name: choice.name } };
  return choice;
}

function toMessages(messages: Message[]): Record<string, unknown>[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    }
    if (message.role === 'user') return { role: 'user', content: message.content };
    const out: Record<string, unknown> = { role: 'assistant', content: message.content ?? null };
    if (message.toolCalls && message.toolCalls.length > 0) {
      out.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      }));
    }
    return out;
  });
}

const STOP_REASONS: Record<string, StopReason> = {
  stop: 'end',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'filtered',
};

export function parseResponse(raw: unknown, configuredModel: string): ParsedText {
  if (!isObject(raw) || !Array.isArray(raw.choices)) {
    throw new InvalidResponseError('openai-compatible: response has no choices array', {
      provider: 'openai-compatible',
    });
  }
  const usageRaw = isObject(raw.usage) ? raw.usage : {};
  const usage: Usage = {
    inputTokens: num(usageRaw.prompt_tokens),
    outputTokens: num(usageRaw.completion_tokens),
  };
  const choice = (raw.choices as unknown[])[0];
  if (!isObject(choice) || !isObject(choice.message)) {
    throw new InvalidResponseError('openai-compatible: first choice has no message', {
      provider: 'openai-compatible',
      usage,
    });
  }
  const message = choice.message;
  const toolCalls: ToolCall[] = [];
  for (const call of Array.isArray(message.tool_calls) ? (message.tool_calls as unknown[]) : []) {
    if (!isObject(call) || !isObject(call.function)) continue;
    toolCalls.push({
      id: typeof call.id === 'string' ? call.id : `call_${toolCalls.length}`,
      name: String(call.function.name),
      input: parseToolArguments('openai-compatible', call.function.arguments, usage),
    });
  }
  const text = typeof message.content === 'string' && message.content !== '' ? message.content : '';
  const providerStopReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  return {
    ...(text ? { text } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage,
    model: typeof raw.model === 'string' ? raw.model : configuredModel,
    stopReason:
      toolCalls.length > 0
        ? 'tool_use'
        : (providerStopReason && STOP_REASONS[providerStopReason]) || 'other',
    providerStopReason,
  };
}
