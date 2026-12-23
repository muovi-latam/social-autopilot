import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledFfmpegPath, ffmpegArgs, hasFfmpeg, renderVideo, resolveFfmpeg } from '../index.js';
import type { RenderVideoInput } from '../index.js';
import { exampleTemplate, LOGO, sineWav, testPng } from './helpers.js';

const beats = [
  { text: 'Your boiler is louder than last winter.', onScreen: 'Noisy boiler?', duration: 2 },
  {
    text: 'That rumble is limescale on the heat exchanger.',
    duration: 1.5,
    image: { data: testPng(1080, 1920) },
  },
  { text: 'Book a flush before the first cold week.', onScreen: 'Book a flush', duration: 2 },
];

const inputsOf = (args: readonly string[]) =>
  args.flatMap((a, i) => (args[i - 1] === '-i' ? [a] : []));

describe('ffmpeg call', () => {
  it('is an argument array whose inputs are all files the renderer wrote', async () => {
    const template = await exampleTemplate('short-video');
    const calls: (readonly string[])[] = [];
    const input: RenderVideoInput = {
      template,
      brand: { logo: LOGO },
      platform: 'instagram',
      beats,
      voice: sineWav(1),
      fps: 30,
      runFfmpeg: async (args) => void calls.push(args),
    };
    const out = await renderVideo(input);
    expect(calls).toHaveLength(1);
    const args = calls[0] ?? [];
    expect(Array.isArray(args)).toBe(true);
    expect(args.every((a) => typeof a === 'string')).toBe(true);
    const workDir = dirname(out.path);
    for (const path of inputsOf(args)) expect(path.startsWith(join(workDir, 'work'))).toBe(true);
    expect(args.at(-1)).toBe(out.path);
    expect(args).toContain('libx264');
    expect(args).toContain('aac');
    expect(out).toMatchObject({ duration: 5.5, width: 1080, height: 1920, fps: 30 });
    await rm(workDir, { recursive: true, force: true });
  });

  it('builds silence when there is no voice, and a clip input for a clip beat', () => {
    const args = ffmpegArgs({
      size: { width: 1080, height: 1920 },
      fps: 30,
      outFile: '/tmp/x/out.mp4',
      beats: [
        { duration: 1, background: { kind: 'clip', path: '/tmp/x/work/clip-1' }, overlays: [] },
      ],
    });
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph).toContain('anullsrc');
    expect(graph).toContain('crop=1080:1920');
    expect(inputsOf(args)).toEqual(['/tmp/x/work/clip-1']);
  });

  it('labels a video with a generated clip and reports a run past the template maximum', async () => {
    const template = await exampleTemplate('short-video');
    const out = await renderVideo({
      template,
      brand: {},
      platform: 'tiktok',
      beats: [{ text: 'Long beat', duration: 31, clip: 0 }],
      clips: [{ data: new Uint8Array([0]) }],
      runFfmpeg: async () => undefined,
    });
    expect(out.report.aiBadge).toBe(true);
    expect(out.report.overDuration).toBe(true);
    await rm(dirname(out.path), { recursive: true, force: true });
  });
});

/**
 * The streams and duration of a file, from `ffmpeg -i` (the bundled ffmpeg has no ffprobe):
 * ffmpeg prints them and exits with an error, as no output is given.
 */
async function probe(path: string) {
  const stderr = await new Promise<string>((resolve) => {
    execFile(resolveFfmpeg().path, ['-hide_banner', '-i', path], (_error, _out, err) =>
      resolve(String(err)),
    );
  });
  const streamOf = (type: 'Video' | 'Audio') =>
    new RegExp(`Stream #\\S+: ${type}: (\\w+)(.*)`).exec(stderr);
  const video = streamOf('Video');
  const audio = streamOf('Audio');
  const size = /, (\d+)x(\d+)[, ]/.exec(video?.[2] ?? '');
  const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
  return {
    video: video && {
      codec: video[1],
      width: Number(size?.[1]),
      height: Number(size?.[2]),
      fps: /, ([\d.]+) fps/.exec(video[2] ?? '')?.[1],
    },
    audio: audio && { codec: audio[1] },
    seconds: duration
      ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
      : Number.NaN,
  };
}

describe('which ffmpeg runs', () => {
  it('takes FFMPEG_PATH first, then the bundled binary, then ffmpeg on PATH', () => {
    expect(resolveFfmpeg({ FFMPEG_PATH: '/opt/ffmpeg/bin/ffmpeg' })).toEqual({
      path: '/opt/ffmpeg/bin/ffmpeg',
      source: 'FFMPEG_PATH',
    });
    const bundled = bundledFfmpegPath();
    expect(resolveFfmpeg({})).toEqual(
      bundled ? { path: bundled, source: 'bundled' } : { path: 'ffmpeg', source: 'PATH' },
    );
  });
});

/** Set in CI: the real render must run, on the bundled binary, instead of being skipped. */
const required = process.env.FFMPEG_REQUIRED === 'bundled';
const ffmpeg = await hasFfmpeg();
if (!ffmpeg && !required) {
  console.warn('no ffmpeg found (bundled or on PATH): skipping the real video render.');
}

describe.skipIf(!ffmpeg && !required)('real render with ffmpeg', () => {
  it.runIf(required)('uses the bundled binary', () => {
    expect(resolveFfmpeg().source).toBe('bundled');
  });

  it('renders three beats with a sine-wave voice into an H.264/AAC MP4 of the right size and length', async () => {
    const template = await exampleTemplate('short-video');
    const out = await renderVideo({
      template,
      brand: { logo: LOGO },
      platform: 'instagram',
      beats,
      voice: sineWav(4),
      fps: 30,
    });
    try {
      const result = await probe(out.path);
      expect(result.video).toEqual({ codec: 'h264', width: 1080, height: 1920, fps: '30' });
      expect(result.audio?.codec).toBe('aac');
      expect(Math.abs(result.seconds - 5.5)).toBeLessThan(0.15);
      expect(out.report.contrast.length).toBeGreaterThan(0);
    } finally {
      await rm(dirname(out.path), { recursive: true, force: true });
    }
  });
});
