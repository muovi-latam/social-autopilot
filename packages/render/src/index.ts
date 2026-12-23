// Server-side rendering of a brand's templates (issue #9): images and carousels with Satori
// and resvg (no browser), short videos with the ffmpeg binary. No database and no network.
export * from './types.js';
export { renderImage, renderCarousel } from './still.js';
export { renderVideo, ffmpegArgs, estimateBeatSeconds, WORDS_PER_MINUTE } from './video.js';
export type { BeatPlan, VideoPlan } from './video.js';
export { reportChecks } from './checks.js';
export type { RenderCheck } from './checks.js';
export { bundledFonts } from './bundled.js';
export { bundledFfmpegPath, hasFfmpeg, resolveFfmpeg, runFfmpeg } from './ffmpeg.js';
export type { FfmpegBinary } from './ffmpeg.js';
export { placeImage } from './images.js';
export type { Placement } from './images.js';
export { hexContrast, isLargeText, PHONE_WIDTH_PT } from './contrast.js';
export { fitText, wrap } from './text.js';
export type { FitResult, FitSpec, TextMeasurer } from './text.js';
export { safeInsets } from './layout.js';
