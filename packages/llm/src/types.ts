// Provider-neutral model interfaces. Every adapter speaks these shapes, so a step can switch
// provider in config without any change to the code that calls it.

/**
 * The steps a model can be configured for (docs/how-it-works.md, Plugging in LLMs). Budget
 * reservations use the cost steps from @social-autopilot/core; see COST_STEP in budget.ts.
 */
export const MODEL_STEPS = ['plan', 'draft', 'check', 'image', 'voice'] as const;
export type ModelStep = (typeof MODEL_STEPS)[number];

export const PROVIDERS = ['anthropic', 'google', 'openai-compatible'] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the tool's input; must be an object schema. */
  inputSchema: Record<string, unknown>;
}

/**
 * `auto`: the model decides. `none`: no tool calls. `required`: at least one tool call.
 * `{ name }`: exactly that tool.
 */
export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };

export interface ToolCall {
  /** Provider call id; synthesised (`call_<n>`) when the provider sends none. */
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content?: string; toolCalls?: ToolCall[] }
  | {
      role: 'tool';
      toolCallId: string;
      /** Name of the tool that was called; Gemini needs it to match the call. */
      name: string;
      content: string;
    };

export interface TextRequest {
  system: string;
  messages: Message[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  /** Upper bound on output tokens; also the output side of the cost estimate. */
  maxTokens: number;
  /** Left out of the request when undefined; some reasoning models reject it. */
  temperature?: number;
  /** Total time allowed for this call in milliseconds, retries and waits included. */
  deadlineMs: number;
}

export interface Usage {
  inputTokens: number;
  /** Output tokens as billed, thinking or reasoning tokens included. */
  outputTokens: number;
}

/** Normalised stop reason; the provider's own value is kept in `providerStopReason`. */
export type StopReason = 'end' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'filtered' | 'other';

export interface TextResult {
  text?: string;
  toolCalls?: ToolCall[];
  usage: Usage;
  /** Model id as reported by the provider, or as configured when it reports none. */
  model: string;
  stopReason: StopReason;
  providerStopReason: string | null;
  /** Cost in USD of this call, as recorded in the budget. */
  costUsd: number;
}

export interface TextModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: TextRequest): Promise<TextResult>;
}

export type ImageResolution = '1K' | '2K' | '4K';

export interface ImageInput {
  mimeType: string;
  /** Base64-encoded bytes. */
  data: string;
}

export interface ImageRequest {
  prompt: string;
  size: { aspectRatio: string; resolution?: ImageResolution };
  /** Number of images; each is a separate provider call. */
  n: number;
  referenceImages?: ImageInput[];
  deadlineMs: number;
}

export interface ImageResult {
  images: ImageInput[];
  /** Any text the model returned next to the images. */
  text?: string;
  model: string;
  /** Cost in USD of all `n` images, as recorded in the budget. */
  costUsd: number;
}

export interface ImageModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: ImageRequest): Promise<ImageResult>;
}

// Video and speech: interfaces only for now. createModels() returns a stub that throws
// NotImplementedError for them, so a configured step fails loudly instead of silently.

export interface VideoRequest {
  prompt: string;
  durationSeconds: number;
  aspectRatio: string;
  referenceImages?: ImageInput[];
  deadlineMs: number;
}

export interface VideoResult {
  videos: { mimeType: string; data?: string; uri?: string }[];
  model: string;
  costUsd: number | null;
}

export interface VideoModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: VideoRequest): Promise<VideoResult>;
}

export interface SpeechRequest {
  text: string;
  voice: string;
  /** e.g. `audio/mpeg`; the adapter's default when left out. */
  format?: string;
  deadlineMs: number;
}

export interface SpeechResult {
  audio: { mimeType: string; data: string };
  model: string;
  costUsd: number | null;
}

export interface SpeechModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: SpeechRequest): Promise<SpeechResult>;
}

/** The fetch signature the adapters use; injectable so tests never touch the network. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
