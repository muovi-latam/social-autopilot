import type { MediaPlan, Platform, Slide, Template } from '@social-autopilot/core';

/** A font file the renderer may use. TTF, OTF or WOFF (not WOFF2). */
export interface FontInput {
  family: string;
  weight: number;
  data: Uint8Array;
}

/** The brand's own assets; the colours and the font family come from the template. */
export interface RenderBrand {
  /** Font files for the template's `font.family`. Without them the bundled Inter is used. */
  fonts?: FontInput[];
  /** SVG or PNG. An SVG may not reference anything outside itself. */
  logo?: Uint8Array;
  /**
   * The words on the AI badge, e.g. the brand's `ai_image` disclosure from rules.yaml.
   * The badge itself cannot be turned off.
   */
  aiLabel?: string;
}

/** A picture for an image slot: PNG or JPEG bytes. */
export interface ImageInput {
  data: Uint8Array;
  /** The point to keep in view when cropping, 0 to 1 from the top-left. Default: the centre. */
  focal?: { x: number; y: number };
  /** True when the picture was generated; the content's media plan can also say so. */
  aiGenerated?: boolean;
}

export interface Size {
  width: number;
  height: number;
}

interface RenderTarget {
  template: Template;
  brand: RenderBrand;
  /** Picks `template.sizes[platform]` and the platform's safe area. */
  platform: Platform;
  /** Overrides the template's size for the platform. */
  size?: Size;
}

export interface RenderImageInput extends RenderTarget {
  /** Plain text by text slot id. Never HTML or markup: it is drawn as written. */
  content: { slots: Record<string, string>; mediaPlan?: MediaPlan };
  /** By image slot id (`image` in the default layout). */
  images?: Record<string, ImageInput>;
}

export interface RenderCarouselInput extends RenderTarget {
  slides: Slide[];
  mediaPlan?: MediaPlan;
  /** By slot id: `slide-1`, `slide-2`… (and `cover` for the first slide). */
  images?: Record<string, ImageInput>;
}

/** One beat of a short video: what is said (burned in as captions) and what is shown. */
export interface VideoBeat {
  /** The spoken line, burned in as captions. */
  text: string;
  /** Up to six words shown big on screen for the beat (the hook card on the first one). */
  onScreen?: string;
  /** Seconds; estimated from the words at 165 per minute when absent. */
  duration?: number;
  /** A still for the beat (slow zoom); ignored when `clip` is set. */
  image?: ImageInput;
  /** Index into `clips`. */
  clip?: number;
}

/** A generated or uploaded video clip (any format ffmpeg reads); its sound is dropped. */
export interface ClipInput {
  data: Uint8Array;
  /** Generated clips are AI media; defaults to true. */
  aiGenerated?: boolean;
}

export interface RenderVideoInput extends RenderTarget {
  beats: VideoBeat[];
  clips?: ClipInput[];
  /** A voice track (WAV, MP3 or M4A bytes); padded with silence or cut to the beats' length. */
  voice?: Uint8Array;
  fps?: number;
  /** Where to write the MP4. Default: a new temporary directory; the caller moves or deletes it. */
  outFile?: string;
  mediaPlan?: MediaPlan;
  /** Replaces the call to the ffmpeg binary (tests); receives the argument array. */
  runFfmpeg?: FfmpegRunner;
}

export type FfmpegRunner = (args: readonly string[]) => Promise<void>;

// --- Report --------------------------------------------------------------------

export interface TextFit {
  /** Slot id; `slide 2 headline`-style for carousels, `beat 3 caption` for videos. */
  slot: string;
  fontSize: number;
  lines: number;
}

export interface TextOverflow extends TextFit {
  maxLines: number;
  minSize: number;
  /** The words that did not fit, even at the minimum size. They are replaced by "…". */
  hidden: string;
}

export interface ImageUpscale {
  slot: string;
  /** How much the picture was enlarged; reported above 1.5. */
  factor: number;
}

export interface TextContrast {
  slot: string;
  /**
   * WCAG contrast ratio between the text colour and what is behind it: the 5th percentile over
   * the pixels behind the lines, so 95 % of the area reaches at least this value.
   */
  ratio: number;
  /** WCAG large text, judged at the size it shows on a 390-point-wide phone. */
  large: boolean;
  required: number;
  pass: boolean;
}

export interface MissingImage {
  slot: string;
  reason: 'not provided' | 'unsupported format';
}

export interface MissingGlyphs {
  slot: string;
  /** Characters no font has; they show as empty boxes. */
  text: string;
}

export interface RenderReport {
  fits: TextFit[];
  overflow: TextOverflow[];
  upscaled: ImageUpscale[];
  contrast: TextContrast[];
  missingImages: MissingImage[];
  missingGlyphs: MissingGlyphs[];
  /** The template's font family was not supplied; the bundled Inter was used. */
  fontFallback: string | null;
  /** An AI label was drawn because a picture or clip was generated. */
  aiBadge: boolean;
}

export interface RenderedImage {
  png: Uint8Array;
  /** The SVG the PNG was rasterised from (pure JavaScript, byte-stable). */
  svg: string;
  width: number;
  height: number;
  report: RenderReport;
}

export interface RenderedCarousel {
  slides: RenderedImage[];
  /** The slides' reports merged. */
  report: RenderReport;
}

export interface RenderedVideo {
  path: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  report: RenderReport & {
    /** The beats run past the template's `max_duration_seconds`. */
    overDuration: boolean;
  };
}
