import type { Reservation } from './budget.js';

// Provider-neutral model interfaces. Every adapter speaks these shapes, so a step can switch
// provider in config without any change to the code that calls it.

/**
 * The steps a model can be configured for (docs/how-it-works.md, Plugging in LLMs). Budget
 * reservations use the cost steps from @social-autopilot/core; see COST_STEP in budget.ts.
 */
export const MODEL_STEPS = ['plan', 'draft', 'check', 'image', 'video', 'voice'] as const;
export type ModelStep = (typeof MODEL_STEPS)[number];

/** Providers that serve the text steps (plan, draft, check). */
export const TEXT_PROVIDERS = ['anthropic', 'google', 'openai-compatible'] as const;
export type TextProvider = (typeof TEXT_PROVIDERS)[number];

/**
 * Every provider an adapter exists for. `http` is the generic adapter configured in YAML;
 * `none` is a step with generation turned off (see NoGenerationConfigured).
 */
export const PROVIDERS = [
  ...TEXT_PROVIDERS,
  'openai',
  'fal',
  'replicate',
  'runway',
  'elevenlabs',
  'http',
  'none',
] as const;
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
  readonly provider: TextProvider;
  readonly model: string;
  generate(request: TextRequest): Promise<TextResult>;
}

export type ImageResolution = '1K' | '2K' | '4K';

export interface ImageInput {
  mimeType: string;
  /** Base64-encoded bytes. */
  data: string;
}

/**
 * Generated media, as bytes. Adapters that receive a URL download it (https only, from the
 * provider's own hosts, with a size cap and a content-type check; see media/download.ts) before
 * returning, because provider URLs expire. `sourceUrl` keeps where it came from.
 */
export interface GeneratedMedia {
  mimeType: string;
  /** Base64-encoded bytes. */
  data: string;
  sourceUrl?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

/** What labels a post's media as AI-generated, and by what (the brand kit's disclosure rule). */
export interface AiLabel {
  aiGenerated: true;
  provider: Provider;
  model: string;
}

/**
 * Returned instead of media when the step is configured as `provider: none`: the caller falls back
 * to the media library and the server-side templates. Nothing was reserved or spent.
 */
export interface NoGenerationConfigured {
  kind: 'no-generation';
  step: ModelStep;
  reason: string;
}

export const isNoGeneration = (value: unknown): value is NoGenerationConfigured =>
  typeof value === 'object' &&
  value !== null &&
  (value as { kind?: unknown }).kind === 'no-generation';

export interface ImageRequest {
  prompt: string;
  size: { aspectRatio: string; resolution?: ImageResolution };
  /** Number of images; each is a separate provider call. */
  n: number;
  referenceImages?: ImageInput[];
  deadlineMs: number;
}

export interface ImageResult {
  kind: 'generated';
  images: GeneratedMedia[];
  /** Any text the model returned next to the images. */
  text?: string;
  model: string;
  /** Cost in USD of all `n` images, as recorded in the budget. */
  costUsd: number;
  label: AiLabel;
}

export interface ImageModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: ImageRequest): Promise<ImageResult | NoGenerationConfigured>;
}

/** An image model that always generates (every adapter except `none`). */
export interface ImageGenerator extends ImageModel {
  generate(request: ImageRequest): Promise<ImageResult>;
}

export interface VideoRequest {
  prompt: string;
  durationSeconds: number;
  aspectRatio: string;
  /** e.g. `720p`; the provider's default when left out. Also picks the per-second price. */
  resolution?: string;
  /** The first one is used as the first frame where the provider supports it. */
  referenceImages?: ImageInput[];
  /** Total time for the job, from submit to the video downloaded. */
  deadlineMs: number;
}

export interface VideoResult {
  kind: 'generated';
  videos: GeneratedMedia[];
  model: string;
  costUsd: number;
  label: AiLabel;
}

/**
 * A submitted video job. Plain JSON, so a worker can store it and poll from another process:
 * every field needed to poll, cancel, settle or release is here.
 */
export interface VideoJob {
  provider: Provider;
  model: string;
  /** The provider's id for the job. */
  jobId: string;
  /** The budget hold made at submit; settled when the job is done, released when it fails. */
  reservation: Reservation;
  submittedAt: number;
  /** Epoch ms after which a pending job is cancelled (where the API allows) and released. */
  deadlineAt: number;
  durationSeconds: number;
  resolution?: string;
  /** Provider-specific poll data (status and result URLs). */
  meta?: Record<string, string>;
}

export type VideoPoll =
  | { status: 'pending'; progress?: number }
  | { status: 'done'; video: VideoResult }
  | { status: 'failed'; error: Error };

export interface VideoModel {
  readonly provider: Provider;
  readonly model: string;
  /** Reserves the estimate and starts the job. Released at once if the submit fails. */
  submit(request: VideoRequest): Promise<VideoJob | NoGenerationConfigured>;
  /**
   * Checks the job once. `done` settles the reservation and downloads the video; `failed`
   * releases it (or settles it when the provider charges for that failure). A job past its
   * deadline is cancelled where the API allows, released, and reported as failed.
   */
  poll(job: VideoJob): Promise<VideoPoll>;
  /** Cancels the job at the provider and releases the reservation; absent when the API has no cancel. */
  cancel?(job: VideoJob): Promise<void>;
  /** Releases the reservation without contacting the provider. */
  release(job: VideoJob): Promise<void>;
  /** Submits, then polls with the injected clock until done, failed or the deadline. */
  generate(request: VideoRequest): Promise<VideoResult | NoGenerationConfigured>;
}

export interface VideoGenerator extends VideoModel {
  submit(request: VideoRequest): Promise<VideoJob>;
  generate(request: VideoRequest): Promise<VideoResult>;
}

export interface SpeechRequest {
  text: string;
  /** The provider's voice id or name. */
  voice: string;
  /** e.g. `audio/mpeg`; the adapter's default when left out. */
  format?: string;
  deadlineMs: number;
}

export interface SpeechResult {
  kind: 'generated';
  audio: GeneratedMedia;
  model: string;
  costUsd: number;
  label: AiLabel;
}

export interface SpeechModel {
  readonly provider: Provider;
  readonly model: string;
  generate(request: SpeechRequest): Promise<SpeechResult | NoGenerationConfigured>;
}

export interface SpeechGenerator extends SpeechModel {
  generate(request: SpeechRequest): Promise<SpeechResult>;
}

/** The fetch signature the adapters use; injectable so tests never touch the network. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
