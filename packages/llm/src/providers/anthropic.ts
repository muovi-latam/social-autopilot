// Anthropic Messages API adapter (text with tool use), plain fetch, no SDK.
//
// Docs (checked 2026-12-23):
// - Request and tool use:  https://platform.claude.com/docs/en/api/messages
// - Errors and retries:    https://platform.claude.com/docs/en/api/errors
// - Model ids:             https://platform.claude.com/docs/en/about-claude/models/overview
//
// POST {baseURL}/v1/messages with `x-api-key` and `anthropic-version: 2023-06-01`. Response
// `content` holds `text` and `tool_use` ({ id, name, input }) blocks; `stop_reason` is one of
// end_turn, max_tokens, stop_sequence, tool_use (refusal and pause_turn exist too). Errors are
// `{ type: 'error', error: { type, message }, request_id }`; 429 may carry `retry-after`; 529 is
// overloaded; `x-should-retry: false` means do not retry.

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

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const ANTHROPIC_VERSION = '2023-06-01';

export function createAnthropicTextModel(options: AdapterOptions): TextModel {
  if (!options.apiKey) throw new Error('anthropic: an API key is required');
  const apiKey = options.apiKey;
  const url = `${trimSlash(options.baseURL ?? ANTHROPIC_BASE_URL)}/v1/messages`;
  const fetch = options.fetch ?? defaultFetch;

  return {
    provider: 'anthropic',
    model: options.model,
    generate: (request) =>
      meteredText('anthropic', options, request, async (signal) =>
        parseResponse(
          await postJson({
            provider: 'anthropic',
            url,
            headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
            body: buildBody(options.model, request),
            fetch,
            signal,
          }),
          options.model,
        ),
      ),
  };
}

export function buildBody(model: string, request: TextRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: toMessages(request.messages),
  };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
    if (request.toolChoice) body.tool_choice = toToolChoice(request.toolChoice);
  }
  return body;
}

function toToolChoice(choice: ToolChoice): Record<string, unknown> {
  if (typeof choice === 'object') return { type: 'tool', name: choice.name };
  return { type: choice === 'required' ? 'any' : choice };
}

/** Tool results go back as `tool_result` blocks in a user turn; consecutive ones share a turn. */
function toMessages(messages: Message[]): Record<string, unknown>[] {
  const out: { role: string; content: Record<string, unknown>[] }[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      const last = out.at(-1);
      if (last && last.role === 'user' && last.content.every((b) => b.type === 'tool_result')) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    } else if (message.role === 'user') {
      out.push({ role: 'user', content: [{ type: 'text', text: message.content }] });
    } else {
      const content: Record<string, unknown>[] = [];
      if (message.content) content.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
      }
      out.push({ role: 'assistant', content });
    }
  }
  return out;
}

const STOP_REASONS: Record<string, StopReason> = {
  end_turn: 'end',
  max_tokens: 'max_tokens',
  stop_sequence: 'stop_sequence',
  tool_use: 'tool_use',
  refusal: 'filtered',
};

export function parseResponse(raw: unknown, configuredModel: string): ParsedText {
  if (!isObject(raw) || !Array.isArray(raw.content)) {
    throw new InvalidResponseError('anthropic: response has no content array', {
      provider: 'anthropic',
    });
  }
  const usageRaw = isObject(raw.usage) ? raw.usage : {};
  const usage: Usage = {
    // Cache reads and writes are reported apart from input_tokens; this package does not use
    // prompt caching, so they are counted at the base input rate to stay on the safe side.
    inputTokens:
      num(usageRaw.input_tokens) +
      num(usageRaw.cache_read_input_tokens) +
      num(usageRaw.cache_creation_input_tokens),
    outputTokens: num(usageRaw.output_tokens),
  };

  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of raw.content as unknown[]) {
    if (!isObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id),
        name: String(block.name),
        input: parseToolArguments('anthropic', block.input, usage),
      });
    }
  }

  const providerStopReason = typeof raw.stop_reason === 'string' ? raw.stop_reason : null;
  return {
    ...(texts.length > 0 ? { text: texts.join('') } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    usage,
    model: typeof raw.model === 'string' ? raw.model : configuredModel,
    stopReason: (providerStopReason && STOP_REASONS[providerStopReason]) || 'other',
    providerStopReason,
  };
}
