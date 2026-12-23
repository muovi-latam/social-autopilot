import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageLayout } from '@social-autopilot/core';
import { imageLayoutSchema } from '@social-autopilot/core';
import {
  bandsFor,
  brandLogo,
  composeFrame,
  emptyReport,
  measureContrast,
  mergeReports,
} from './compose.js';
import { runFfmpeg } from './ffmpeg.js';
import { fontBookFor } from './fonts.js';
import { regionBox, resolveSize, safeBox, safeInsets, scaleOf, textLayouts } from './layout.js';
import { panelPadding, rasterise } from './scene.js';
import { cleanText, wrap } from './text.js';
import type { RenderedVideo, RenderReport, RenderVideoInput, Size } from './types.js';

/** Speaking rate used when a beat has no duration (the skills' beats.py default). */
export const WORDS_PER_MINUTE = 165;

/** Ken Burns: a still zooms in by this much over its beat. */
const ZOOM = 0.08;

export function estimateBeatSeconds(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1.5, (words / WORDS_PER_MINUTE) * 60 + 0.4);
}

const fullBleed: ImageLayout = imageLayoutSchema.parse({
  id: 'image',
  region: { x: 0, y: 0, w: 100, h: 100 },
  bleed: true,
});

/** What one beat contributes to the ffmpeg call; every path is a file this package wrote. */
export interface BeatPlan {
  duration: number;
  background:
    | { kind: 'still'; path: string; focal: { x: number; y: number } }
    | { kind: 'clip'; path: string };
  /** Caption overlays (transparent PNGs) and when each shows, in seconds from the beat's start. */
  overlays: Array<{ path: string; from: number; to: number }>;
}

export interface VideoPlan {
  size: Size;
  fps: number;
  beats: BeatPlan[];
  voicePath?: string;
  outFile: string;
}

const num = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * The ffmpeg argument array for a video plan. Pure: every value in the filter graph is a number
 * computed here, and every input is a path from the plan.
 */
export function ffmpegArgs(plan: VideoPlan): string[] {
  const { width: W, height: H } = plan.size;
  const fps = plan.fps;
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
  const filters: string[] = [];
  let input = 0;
  const total = plan.beats.reduce((a, b) => a + b.duration, 0);

  plan.beats.forEach((beat, i) => {
    const frames = Math.max(1, Math.round(beat.duration * fps));
    const bg = input++;
    if (beat.background.kind === 'still') {
      args.push('-i', beat.background.path);
      const { x, y } = beat.background.focal;
      filters.push(
        `[${bg}:v]scale=${W * 2}:${H * 2},` +
          `zoompan=z='1+${ZOOM}*on/${frames}':x='(iw-iw/zoom)*${num(x)}':y='(ih-ih/zoom)*${num(y)}'` +
          `:d=${frames}:s=${W}x${H}:fps=${fps},trim=end_frame=${frames},setpts=PTS-STARTPTS[bg${i}]`,
      );
    } else {
      args.push('-i', beat.background.path);
      filters.push(
        `[${bg}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${fps},` +
          `tpad=stop_mode=clone:stop_duration=${num(beat.duration)},` +
          `trim=end_frame=${frames},setpts=PTS-STARTPTS[bg${i}]`,
      );
    }
    let last = `bg${i}`;
    beat.overlays.forEach((overlay, j) => {
      const ov = input++;
      args.push(
        '-loop',
        '1',
        '-framerate',
        String(fps),
        '-t',
        num(beat.duration),
        '-i',
        overlay.path,
      );
      const label = `o${i}_${j}`;
      filters.push(
        `[${last}][${ov}:v]overlay=0:0:eof_action=pass:enable='between(t,${num(overlay.from)},${num(overlay.to)})'[${label}]`,
      );
      last = label;
    });
    filters.push(
      `[${last}]trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[v${i}]`,
    );
  });
  filters.push(
    `${plan.beats.map((_, i) => `[v${i}]`).join('')}concat=n=${plan.beats.length}:v=1:a=0[vout]`,
  );
  if (plan.voicePath) {
    const voice = input++;
    args.push('-i', plan.voicePath);
    filters.push(`[${voice}:a]aresample=48000,apad,atrim=0:${num(total)},asetpts=N/SR/TB[aout]`);
  } else {
    filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${num(total)}[aout]`);
  }
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    '-t',
    num(total),
    plan.outFile,
  );
  return args;
}

/** Splits a spoken line into caption chunks that each fit the caption box at its full size. */
function captionChunks(text: string, fits: (chunk: string) => boolean): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let chunk = '';
  for (const word of words) {
    const candidate = chunk ? `${chunk} ${word}` : word;
    if (chunk && !fits(candidate)) {
      chunks.push(chunk);
      chunk = word;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

/**
 * Renders a vertical short video: per beat a still with a slow zoom (or a clip), the beat's
 * on-screen card, captions burned in from the spoken text inside the safe area, the logo and,
 * whenever a picture or clip is generated, the AI badge on every frame; then a voice track or
 * silence. Needs the ffmpeg binary (H.264 and AAC).
 */
export async function renderVideo(input: RenderVideoInput): Promise<RenderedVideo> {
  const { template, brand, platform, beats } = input;
  if (template.format !== 'video') {
    throw new Error(`template "${template.id}" is a ${template.format}, not a video`);
  }
  if (beats.length === 0) throw new Error('a video needs at least one beat');
  const fps = input.fps ?? 30;
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error('fps must be 1 to 60');
  const size = resolveSize(template, platform, input.size);
  if (size.width % 2 || size.height % 2) throw new Error('H.264 needs an even width and height');
  const book = await fontBookFor(template.font.family, brand.fonts);
  const clips = input.clips ?? [];
  const plan = (input.mediaPlan?.slots ?? []).filter((s) => s.source !== 'none');

  for (const beat of beats) {
    if (beat.clip !== undefined && !clips[beat.clip]) {
      throw new Error(`beat refers to clip ${beat.clip}, which was not provided`);
    }
    if (beat.duration !== undefined && !(beat.duration > 0 && Number.isFinite(beat.duration))) {
      throw new Error('a beat duration must be a positive number of seconds');
    }
  }
  const ai =
    plan.some((s) => s.source === 'generate') ||
    beats.some((b) =>
      b.clip !== undefined ? clips[b.clip]?.aiGenerated !== false : b.image?.aiGenerated === true,
    );

  const layouts = textLayouts(template, [], bandsFor(template, !!brandLogo(brand), ai, false));
  const captionLayout = layouts.caption;
  const safe = safeBox(size, safeInsets(template, platform, size));

  const workDir = await mkdtemp(join(tmpdir(), 'social-autopilot-render-'));
  const work = join(workDir, 'work');
  await mkdir(work);
  const outFile = input.outFile ?? join(workDir, 'video.mp4');
  const reports: RenderReport[] = [];

  try {
    const beatPlans: BeatPlan[] = [];
    for (const [index, beat] of beats.entries()) {
      const n = index + 1;
      const text = cleanText(beat.text);
      const raw = beat.duration ?? estimateBeatSeconds(text);
      const duration = Math.max(1, Math.round(raw * fps)) / fps;

      // Background layer: a clip, or a still (the beat's picture or the template colour).
      let background: BeatPlan['background'];
      let stillScene;
      if (beat.clip !== undefined) {
        const path = join(work, `clip-${n}`);
        await writeFile(path, clips[beat.clip]?.data ?? new Uint8Array());
        background = { kind: 'clip', path };
      } else {
        const expected = new Set(plan.some((s) => s.slot === `beat-${n}`) ? ['image'] : []);
        const frame = composeFrame({
          template,
          brand,
          book,
          platform,
          size,
          texts: [],
          layouts: {},
          images: [fullBleed],
          pictures: { image: beat.image },
          expected,
          imageLabel: () => `beat ${n} image`,
          ai: false,
          opaque: true,
          withLogo: false,
        });
        reports.push(frame.report);
        stillScene = frame.scene;
        const path = join(work, `still-${n}.png`);
        await writeFile(path, (await rasterise(stillScene, book)).png);
        const placed = stillScene.images[0];
        const focal = beat.image?.focal ?? { x: 0.5, y: 0.5 };
        const fx = placed ? (placed.place.left + focal.x * placed.place.width) / size.width : 0.5;
        const fy = placed ? (placed.place.top + focal.y * placed.place.height) / size.height : 0.5;
        background = {
          kind: 'still',
          path,
          focal: { x: Math.min(1, Math.max(0, fx)), y: Math.min(1, Math.max(0, fy)) },
        };
      }

      // Caption chunks, each shown for a share of the beat proportional to its length.
      const chunks =
        captionLayout && text
          ? captionChunks(text, (chunk) => {
              const fontSize = captionLayout.size * scaleOf(size);
              const pad = captionLayout.panel === 'none' ? 0 : panelPadding(fontSize).x;
              const box = regionBox(captionLayout.region, safe);
              const lines = wrap(chunk, box.w - 2 * pad, (s) =>
                book.width(s, fontSize, template.font.body_weight),
              );
              return lines.length <= captionLayout.max_lines;
            })
          : [''];
      const totalChars = chunks.reduce((a, c) => a + Math.max(1, c.length), 0);
      const overlays: BeatPlan['overlays'] = [];
      let at = 0;
      for (const [j, chunk] of chunks.entries()) {
        const share = (duration * Math.max(1, chunk.length)) / totalChars;
        const suffix = chunks.length > 1 ? ` ${j + 1}/${chunks.length}` : '';
        const frame = composeFrame({
          template,
          brand,
          book,
          platform,
          size,
          texts: [
            ...(beat.onScreen
              ? [{ key: 'on_screen', label: `beat ${n} on_screen`, text: beat.onScreen }]
              : []),
            { key: 'caption', label: `beat ${n} caption${suffix}`, text: chunk },
          ],
          layouts,
          images: [],
          pictures: {},
          expected: new Set(),
          imageLabel: (id) => id,
          ai,
          opaque: false,
        });
        // The on-screen card is the same in every chunk: report it once.
        if (j > 0) {
          frame.report.fits = frame.report.fits.filter((f) => !f.slot.endsWith('on_screen'));
          frame.report.overflow = frame.report.overflow.filter(
            (f) => !f.slot.endsWith('on_screen'),
          );
          frame.report.missingGlyphs = frame.report.missingGlyphs.filter(
            (f) => !f.slot.endsWith('on_screen'),
          );
        }
        if (stillScene && j === 0) {
          // Contrast against the still behind it; a clip's pixels are not known here.
          const composite = {
            ...frame.scene,
            background: template.colors.background,
            images: stillScene.images,
          };
          measureContrast(
            composite,
            await rasterise(composite, book, true),
            frame.report,
            template.colors.background,
          );
        }
        reports.push(frame.report);
        const path = join(work, `overlay-${n}-${j + 1}.png`);
        await writeFile(path, (await rasterise(frame.scene, book)).png);
        const last = j === chunks.length - 1;
        overlays.push({ path, from: at, to: last ? duration + 1 : at + share });
        at += share;
      }
      beatPlans.push({ duration, background, overlays });
    }

    let voicePath: string | undefined;
    if (input.voice) {
      voicePath = join(work, 'voice');
      await writeFile(voicePath, input.voice);
    }

    const videoPlan: VideoPlan = {
      size,
      fps,
      beats: beatPlans,
      outFile,
      ...(voicePath ? { voicePath } : {}),
    };
    await (input.runFfmpeg ?? runFfmpeg)(ffmpegArgs(videoPlan));
    await rm(input.outFile ? workDir : work, { recursive: true, force: true });

    const duration = beatPlans.reduce((a, b) => a + b.duration, 0);
    const report = reports.length > 0 ? mergeReports(reports) : emptyReport();
    report.fontFallback = book.fallbackFrom;
    return {
      path: outFile,
      duration: Math.round(duration * 1000) / 1000,
      width: size.width,
      height: size.height,
      fps,
      report: {
        ...report,
        aiBadge: ai,
        overDuration:
          template.max_duration_seconds !== undefined && duration > template.max_duration_seconds,
      },
    };
  } catch (error) {
    await rm(workDir, { recursive: true, force: true });
    throw error;
  }
}
