// Prices per model, used to estimate a call's cost before it runs (for the budget reservation)
// and to compute its real cost after. Every entry names its source and the date it was checked.
//
// A model with no entry has an UNKNOWN cost: estimateCost and actualCost return null, never 0.
// Callers and the budget must treat null as unknown (see budget.ts). To price a model that is
// not here, a local model (cost 0) or a negotiated rate, add it under `prices` in the models
// config; config entries replace the defaults for the same key.

import type { ImageRequest, ImageResolution, Provider, TextRequest, Usage } from './types.js';

export interface TokenPrice {
  kind: 'tokens';
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens (thinking/reasoning included). */
  outputPerMTok: number;
  /** Higher prices when the prompt is over `aboveInputTokens`. */
  longContext?: { aboveInputTokens: number; inputPerMTok: number; outputPerMTok: number };
  source: string;
  /** ISO date the price was last checked against `source`. */
  checked: string;
  note?: string;
}

export interface ImagePrice {
  kind: 'image';
  /** USD per output image, by resolution. Input tokens are not counted. */
  perImage: Partial<Record<ImageResolution, number>>;
  source: string;
  checked: string;
  note?: string;
}

export type PriceEntry = TokenPrice | ImagePrice;

/** Keyed by `${provider}/${model}`. */
export type PriceTable = Record<string, PriceEntry>;

export const priceKey = (provider: Provider, model: string): string => `${provider}/${model}`;

const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing';
const GOOGLE = 'https://aistudio.google.com/docs/pricing';
const OPENAI = 'https://developers.openai.com/api/docs/pricing';
const CHECKED = '2026-12-23';

const tokens = (
  inputPerMTok: number,
  outputPerMTok: number,
  source: string,
  extra: Partial<TokenPrice> = {},
): TokenPrice => ({
  kind: 'tokens',
  inputPerMTok,
  outputPerMTok,
  source,
  checked: CHECKED,
  ...extra,
});

const image = (perImage: ImagePrice['perImage'], source: string): ImagePrice => ({
  kind: 'image',
  perImage,
  source,
  checked: CHECKED,
});

const GEMINI_FLASH_NOTE =
  'Priced at the rate from 2027-01-01 ($1.50/$7.50); it is $0.75/$3.75 through 2026-12-31. ' +
  'The higher rate keeps estimates on the safe side.';
const OPENAI_LONG_NOTE =
  'Standard tier, short context. Requests over 272,000 input tokens cost more and are not modelled.';

export const DEFAULT_PRICES: PriceTable = {
  [priceKey('anthropic', 'claude-fable-5-2')]: tokens(8, 40, ANTHROPIC),
  [priceKey('anthropic', 'claude-opus-5-6')]: tokens(4, 20, ANTHROPIC),
  [priceKey('anthropic', 'claude-sonnet-5-6')]: tokens(2, 10, ANTHROPIC),
  [priceKey('anthropic', 'claude-haiku-5-5')]: tokens(0.1, 0.5, ANTHROPIC, {
    longContext: { aboveInputTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
  }),

  [priceKey('google', 'gemini-3.1-pro-preview')]: tokens(2, 12, GOOGLE, {
    longContext: { aboveInputTokens: 200_000, inputPerMTok: 4, outputPerMTok: 18 },
  }),
  [priceKey('google', 'gemini-3.8-flash')]: tokens(1.5, 7.5, GOOGLE, { note: GEMINI_FLASH_NOTE }),
  [priceKey('google', 'gemini-3.6-flash')]: tokens(1.5, 7.5, GOOGLE, { note: GEMINI_FLASH_NOTE }),
  [priceKey('google', 'gemini-3.5-flash-lite')]: tokens(0.3, 2.5, GOOGLE),
  [priceKey('google', 'gemini-3.1-flash-lite')]: tokens(0.25, 1.5, GOOGLE, {
    note: 'Text, image and video input price; audio input costs more.',
  }),
  [priceKey('google', 'gemini-2.5-flash-lite')]: tokens(0.1, 0.4, GOOGLE),
  [priceKey('google', 'gemini-nano-banana-3')]: image(
    { '1K': 0.0336, '2K': 0.0504, '4K': 0.113 },
    GOOGLE,
  ),
  [priceKey('google', 'gemini-nano-banana-2.1')]: image(
    { '1K': 0.0336, '2K': 0.0504, '4K': 0.113 },
    GOOGLE,
  ),
  [priceKey('google', 'gemini-3.1-flash-image')]: image(
    { '1K': 0.067, '2K': 0.101, '4K': 0.151 },
    GOOGLE,
  ),
  [priceKey('google', 'gemini-3.1-flash-lite-image')]: image({ '1K': 0.0336 }, GOOGLE),
  [priceKey('google', 'gemini-3-pro-image')]: image(
    { '1K': 0.134, '2K': 0.134, '4K': 0.24 },
    GOOGLE,
  ),

  [priceKey('openai-compatible', 'gpt-6.2-sol')]: tokens(2, 10, OPENAI, { note: OPENAI_LONG_NOTE }),
  [priceKey('openai-compatible', 'gpt-6.1-terra')]: tokens(1, 5, OPENAI, {
    note: OPENAI_LONG_NOTE,
  }),
  [priceKey('openai-compatible', 'gpt-6-luna')]: tokens(0.1, 0.5, OPENAI, {
    note: OPENAI_LONG_NOTE,
  }),
  [priceKey('openai-compatible', 'gpt-5.4-mini')]: tokens(0.75, 4.5, OPENAI, {
    note: OPENAI_LONG_NOTE,
  }),
  [priceKey('openai-compatible', 'gpt-5.4-nano')]: tokens(0.2, 1.25, OPENAI, {
    note: OPENAI_LONG_NOTE,
  }),
};

/** The defaults with config overrides applied on top (override wins per key). */
export function mergePrices(overrides: PriceTable = {}, defaults: PriceTable = DEFAULT_PRICES) {
  return { ...defaults, ...overrides };
}

// Rough input-token estimate, deliberately on the high side so the reservation covers the call:
// one token per 3 characters (newer tokenizers produce ~30% more tokens than the usual 4), plus
// a fixed overhead per message and for the provider's hidden tool-use prompt.
const CHARS_PER_TOKEN = 3;
const PER_MESSAGE_TOKENS = 8;
const TOOLS_OVERHEAD_TOKENS = 600;

export function estimateInputTokens(request: TextRequest): number {
  let chars = request.system.length;
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      chars += (message.content ?? '').length + JSON.stringify(message.toolCalls ?? []).length;
    } else {
      chars += message.content.length;
    }
  }
  const tools = request.tools ?? [];
  if (tools.length > 0) chars += JSON.stringify(tools).length;
  return (
    Math.ceil(chars / CHARS_PER_TOKEN) +
    PER_MESSAGE_TOKENS * request.messages.length +
    (tools.length > 0 ? TOOLS_OVERHEAD_TOKENS : 0)
  );
}

export interface TextCost {
  /** Upper-bound estimate: estimated input plus `maxTokens` of output. Null if unpriced. */
  estimateCost(request: TextRequest): number | null;
  /** Real cost from the provider's reported usage. Null if unpriced. */
  actualCost(usage: Usage): number | null;
}

export function textCost(price: PriceEntry | undefined): TextCost {
  const tokenPrice = price?.kind === 'tokens' ? price : undefined;
  return {
    estimateCost: (request) =>
      tokenPrice
        ? tokenCost(tokenPrice, {
            inputTokens: estimateInputTokens(request),
            outputTokens: request.maxTokens,
          })
        : null,
    actualCost: (usage) => (tokenPrice ? tokenCost(tokenPrice, usage) : null),
  };
}

function tokenCost(price: TokenPrice, usage: Usage): number {
  const rates =
    price.longContext && usage.inputTokens > price.longContext.aboveInputTokens
      ? price.longContext
      : price;
  return (usage.inputTokens * rates.inputPerMTok + usage.outputTokens * rates.outputPerMTok) / 1e6;
}

export interface ImageCost {
  estimateCost(request: ImageRequest): number | null;
  actualCost(usage: { images: number; resolution: ImageResolution }): number | null;
}

export const DEFAULT_IMAGE_RESOLUTION: ImageResolution = '1K';

export function imageCost(price: PriceEntry | undefined): ImageCost {
  const perImage = (resolution: ImageResolution): number | null =>
    price?.kind === 'image' ? (price.perImage[resolution] ?? null) : null;
  return {
    estimateCost: (request) => {
      const each = perImage(request.size.resolution ?? DEFAULT_IMAGE_RESOLUTION);
      return each === null ? null : each * request.n;
    },
    actualCost: ({ images, resolution }) => {
      const each = perImage(resolution);
      return each === null ? null : each * images;
    },
  };
}
