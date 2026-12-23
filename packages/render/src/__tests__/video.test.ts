import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ffmpegArgs, hasFfmpeg, renderVideo } from '../index.js';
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

const ffmpeg = await hasFfmpeg();
if (!ffmpeg) {
  console.warn('ffmpeg is not installed: skipping the real video render (CI installs it).');
}

describe.skipIf(!ffmpeg)('real render with ffmpeg', () => {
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
      const { stdout } = await promisify(execFile)('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,width,height,avg_frame_rate:format=duration',
        '-of',
        'json',
        out.path,
      ]);
      const probe = JSON.parse(stdout) as {
        streams: Array<{
          codec_type: string;
          codec_name: string;
          width?: number;
          height?: number;
          avg_frame_rate?: string;
        }>;
        format: { duration: string };
      };
      const video = probe.streams.find((s) => s.codec_type === 'video');
      const audio = probe.streams.find((s) => s.codec_type === 'audio');
      expect(video).toMatchObject({
        codec_name: 'h264',
        width: 1080,
        height: 1920,
        avg_frame_rate: '30/1',
      });
      expect(audio?.codec_name).toBe('aac');
      expect(Math.abs(Number(probe.format.duration) - 5.5)).toBeLessThan(0.15);
      expect(out.report.contrast.length).toBeGreaterThan(0);
    } finally {
      await rm(dirname(out.path), { recursive: true, force: true });
    }
  });
});
