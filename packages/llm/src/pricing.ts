// Prices per model, used to estimate a call's cost before it runs (for the budget reservation)
// and to compute its real cost after. Every entry names its source and the date it was checked.
//
// A model with no entry has an UNKNOWN cost: estimateCost and actualCost return null, never 0.
// Callers and the budget must treat null as unknown (see budget.ts). To price a model that is
// not here, a local model (cost 0) or a negotiated rate, add it under `prices` in the models
// config; config entries replace the defaults for the same key.

import type {
  ImageRequest,
  ImageResolution,
  Provider,
  SpeechRequest,
  TextRequest,
  Usage,
  VideoRequest,
} from './types.js';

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
  /**
   * USD per output image, by a tier key the adapter computes: the resolution (`1K`, `2K`, `4K`)
   * for Gemini, `quality/size` (e.g. `medium/1024x1536`) for OpenAI. `*` prices any other tier.
   * Input tokens are not counted here.
   */
  perImage: Record<string, number>;
  /**
   * For providers that bill images by tokens and report them (OpenAI): the real cost is computed
   * from the reported usage, and `perImage` is only the estimate.
   */
  usageTokens?: { textInputPerMTok: number; imageInputPerMTok: number; outputPerMTok: number };
  source: string;
  checked: string;
  note?: string;
}

export interface VideoPrice {
  kind: 'video';
  /** USD per second of output video, by resolution (`720p`…); `*` prices any other. */
  perSecond: Record<string, number>;
  /** A floor some providers charge per generation. */
  minimumUsd?: number;
  source: string;
  checked: string;
  note?: string;
}

/** Speech, as the provider bills it: per 1,000 characters of text or per minute of audio. */
export interface SpeechPrice {
  kind: 'speech';
  per1kChars?: number;
  perMinute?: number;
  source: string;
  checked: string;
  note?: string;
}

export type PriceEntry = TokenPrice | ImagePrice | VideoPrice | SpeechPrice;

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

const image = (
  perImage: ImagePrice['perImage'],
  source: string,
  extra: Partial<ImagePrice> = {},
): ImagePrice => ({
  kind: 'image',
  perImage,
  source,
  checked: CHECKED,
  ...extra,
});

const video = (
  perSecond: VideoPrice['perSecond'],
  source: string,
  extra: Partial<VideoPrice> = {},
): VideoPrice => ({ kind: 'video', perSecond, source, checked: CHECKED, ...extra });

const speech = (
  rate: { per1kChars: number } | { perMinute: number },
  source: string,
  extra: Partial<SpeechPrice> = {},
): SpeechPrice => ({ kind: 'speech', ...rate, source, checked: CHECKED, ...extra });

const OPENAI_IMAGES = 'https://developers.openai.com/api/docs/guides/image-generation';
const GOOGLE_OMNI = 'https://aistudio.google.com/docs/models/gemini-omni-flash';
const ELEVENLABS = 'https://elevenlabs.io/pricing/api';
const RUNWAY = 'https://docs.dev.runwayml.com/guides/pricing';

// OpenAI GPT Image: the guide's per-image table (Standard tier, output only), by quality and size.
// Portrait and landscape cost the same. Real cost comes from the reported token usage.
type Quality = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const openaiImage = (table: Partial<Record<Quality, [square: number, tall: number]>>) => {
  const perImage: Record<string, number> = {};
  for (const [quality, [square, tall]] of Object.entries(table) as [Quality, [number, number]][]) {
    perImage[`${quality}/1024x1024`] = square;
    perImage[`${quality}/1024x1536`] = tall;
    perImage[`${quality}/1536x1024`] = tall;
  }
  return image(perImage, OPENAI_IMAGES, {
    usageTokens: { textInputPerMTok: 5, imageInputPerMTok: 8, outputPerMTok: 30 },
    note:
      "perImage is the guide's output-only estimate; Sunburst and Flare can use different token " +
      'counts for one quality, so the adapter reserves 25% more plus the prompt. The settled ' +
      'cost uses the token usage the API reports ($5 text in, $8 image in, $30 out per 1M, ' +
      'https://developers.openai.com/api/docs/pricing).',
  });
};
const GPT_IMAGE_2 = openaiImage({
  low: [0.00588, 0.00474],
  medium: [0.05268, 0.04116],
  high: [0.21072, 0.16464],
});
const GPT_IMAGE_2_5 = openaiImage({
  low: [0.00588, 0.00474],
  medium: [0.01317, 0.01029],
  high: [0.05268, 0.04116],
  xhigh: [0.09366, 0.07377],
  max: [0.21072, 0.16464],
});
const GPT_IMAGE_2_6 = openaiImage({
  low: [0.02472, 0.01992],
  medium: [0.04347, 0.03396],
  high: [0.05268, 0.04116],
  xhigh: [0.09366, 0.07377],
  max: [0.21072, 0.16464],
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

  // Gemini Omni Flash: $12 per 1M video output tokens at 1,931 / 5,792 / 8,688 / 17,376 tokens
  // per second for 360p / 720p / 1080p / 4K, i.e. $0.023 / $0.070 / $0.104 / $0.209 a second.
  // Rounded up to cover the input ($1.50/1M) and thinking ($9/1M) tokens, not metered apart.
  [priceKey('google', 'gemini-omni-1.2-flash')]: video(
    { '360p': 0.025, '720p': 0.075, '1080p': 0.11, '4k': 0.22 },
    GOOGLE_OMNI,
    { note: 'Derived from the per-token price; rounded up (see pricing.ts).' },
  ),
  // Gemini TTS: priced at the rate from 2027-01-01 ($18 / $12 per 1M audio tokens, "$0.0045 /
  // $0.003 per 10s audio"), rounded up to cover the text input. Half that through 2026-12-31.
  [priceKey('google', 'gemini-3.8-flash-tts')]: speech({ perMinute: 0.03 }, GOOGLE, {
    note: '$0.027/min of audio from 2027-01-01, plus $1/1M text input tokens.',
  }),
  [priceKey('google', 'gemini-3.8-flash-lite-tts')]: speech({ perMinute: 0.02 }, GOOGLE, {
    note: '$0.018/min of audio from 2027-01-01, plus $1/1M text input tokens.',
  }),

  [priceKey('openai', 'gpt-image-2')]: GPT_IMAGE_2,
  [priceKey('openai', 'gpt-image-2.5-sunburst')]: GPT_IMAGE_2_5,
  [priceKey('openai', 'gpt-image-2.5-flare')]: GPT_IMAGE_2_5,
  [priceKey('openai', 'gpt-image-2.6-sunburst')]: GPT_IMAGE_2_6,
  [priceKey('openai', 'gpt-image-2.6-flare')]: GPT_IMAGE_2_6,

  // ElevenLabs API: the same dollar price per 1,000 characters on every plan.
  [priceKey('elevenlabs', 'eleven_v4')]: speech({ per1kChars: 0.08 }, ELEVENLABS),
  [priceKey('elevenlabs', 'eleven_v4_turbo')]: speech({ per1kChars: 0.04 }, ELEVENLABS),
  [priceKey('elevenlabs', 'eleven_v3')]: speech({ per1kChars: 0.08 }, ELEVENLABS),
  [priceKey('elevenlabs', 'eleven_v3_conversational')]: speech({ per1kChars: 0.04 }, ELEVENLABS),
  [priceKey('elevenlabs', 'eleven_multilingual_v2')]: speech({ per1kChars: 0.08 }, ELEVENLABS),
  [priceKey('elevenlabs', 'eleven_flash_v2_5')]: speech({ per1kChars: 0.04 }, ELEVENLABS),

  // Runway: 1 credit = $0.01. The settled cost uses the credits the task reports.
  [priceKey('runway', 'gen4.5')]: video({ '*': 0.12 }, RUNWAY, { note: '12 credits/s.' }),
  [priceKey('runway', 'gen4_turbo')]: video({ '*': 0.05 }, RUNWAY, {
    note: '5 credits/s; image to video only.',
  }),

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
  /** Estimate for `request.n` images at `tier` (the resolution when left out). */
  estimateCost(request: ImageRequest, tier?: string): number | null;
  actualCost(usage: {
    images: number;
    resolution?: ImageResolution;
    tier?: string;
    tokens?: { textInput: number; imageInput: number; output: number };
  }): number | null;
}

export const DEFAULT_IMAGE_RESOLUTION: ImageResolution = '1K';

/** The price for `tier`, or the `*` entry, or null. */
function tierPrice(table: Record<string, number>, tier: string): number | null {
  return table[tier] ?? table['*'] ?? null;
}

export function imageCost(price: PriceEntry | undefined): ImageCost {
  const imagePrice = price?.kind === 'image' ? price : undefined;
  const perImage = (tier: string): number | null =>
    imagePrice ? tierPrice(imagePrice.perImage, tier) : null;
  return {
    estimateCost: (request, tier) => {
      const each = perImage(tier ?? request.size.resolution ?? DEFAULT_IMAGE_RESOLUTION);
      if (each === null) return null;
      const usage = imagePrice?.usageTokens;
      if (!usage) return each * request.n;
      // Token-billed: a margin on the table, plus the prompt at the text input rate.
      const prompt =
        (Math.ceil(request.prompt.length / CHARS_PER_TOKEN) * usage.textInputPerMTok) / 1e6;
      return (each * 1.25 + prompt) * request.n;
    },
    actualCost: ({ images, resolution, tier, tokens }) => {
      const usage = imagePrice?.usageTokens;
      if (usage && tokens) {
        return (
          (tokens.textInput * usage.textInputPerMTok +
            tokens.imageInput * usage.imageInputPerMTok +
            tokens.output * usage.outputPerMTok) /
          1e6
        );
      }
      const each = perImage(tier ?? resolution ?? DEFAULT_IMAGE_RESOLUTION);
      return each === null ? null : each * images;
    },
  };
}

export interface VideoCost {
  estimateCost(request: Pick<VideoRequest, 'durationSeconds' | 'resolution'>): number | null;
  /** Cost of `seconds` of video at `resolution`; the minimum applies. */
  actualCost(usage: { seconds: number; resolution?: string }): number | null;
}

export function videoCost(price: PriceEntry | undefined): VideoCost {
  const videoPrice = price?.kind === 'video' ? price : undefined;
  const cost = (seconds: number, resolution: string | undefined): number | null => {
    if (!videoPrice) return null;
    const each = tierPrice(videoPrice.perSecond, resolution ?? '*');
    if (each === null) return null;
    return Math.max(each * seconds, videoPrice.minimumUsd ?? 0);
  };
  return {
    estimateCost: (request) => cost(request.durationSeconds, request.resolution),
    actualCost: ({ seconds, resolution }) => cost(seconds, resolution),
  };
}

// Speech billed per minute is estimated from the text at a slow speaking rate, so the estimate
// runs high: 8 characters a second (conversational speech is closer to 14).
const SPEECH_CHARS_PER_SECOND = 8;

export interface SpeechCost {
  estimateCost(request: Pick<SpeechRequest, 'text'>): number | null;
  /** From the characters sent, or the audio's duration when the price is per minute. */
  actualCost(usage: { characters: number; durationSeconds?: number }): number | null;
}

export function speechCost(price: PriceEntry | undefined): SpeechCost {
  const speechPrice = price?.kind === 'speech' ? price : undefined;
  const byChars = (characters: number): number | null =>
    speechPrice?.per1kChars !== undefined ? (characters / 1000) * speechPrice.per1kChars : null;
  const byMinutes = (seconds: number): number | null =>
    speechPrice?.perMinute !== undefined ? (seconds / 60) * speechPrice.perMinute : null;
  return {
    estimateCost: ({ text }) =>
      byChars(text.length) ?? byMinutes(text.length / SPEECH_CHARS_PER_SECOND),
    actualCost: ({ characters, durationSeconds }) =>
      byChars(characters) ?? byMinutes(durationSeconds ?? characters / SPEECH_CHARS_PER_SECOND),
  };
}
