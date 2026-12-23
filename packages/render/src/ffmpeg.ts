import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { FfmpegRunner } from './types.js';

/**
 * Which ffmpeg binary videos are rendered with, in this order:
 * 1. `FFMPEG_PATH`, when set (the Docker image points it at the system's ffmpeg);
 * 2. the binary of the optional dependency `ffmpeg-static` (macOS arm64 and x64, Windows x64,
 *    Linux x64), which npm downloads at install, so the local app needs no ffmpeg installed;
 * 3. `ffmpeg` on PATH.
 * The bundled binary is a GPL build (see THIRD_PARTY_NOTICES.md). It is run as a separate
 * program, never linked into this code.
 */
export interface FfmpegBinary {
  path: string;
  source: 'FFMPEG_PATH' | 'bundled' | 'PATH';
}

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The path of ffmpeg-static's binary, or null when the package or its download is missing. */
export function bundledFfmpegPath(): string | null {
  try {
    const path = createRequire(import.meta.url)('ffmpeg-static') as unknown;
    return typeof path === 'string' && isFile(path) ? path : null;
  } catch {
    return null;
  }
}

export function resolveFfmpeg(env: NodeJS.ProcessEnv = process.env): FfmpegBinary {
  const configured = env.FFMPEG_PATH?.trim();
  if (configured) return { path: configured, source: 'FFMPEG_PATH' };
  const bundled = bundledFfmpegPath();
  if (bundled) return { path: bundled, source: 'bundled' };
  return { path: 'ffmpeg', source: 'PATH' };
}

/**
 * Runs ffmpeg (see `resolveFfmpeg`) with a fixed argument array: no shell, so nothing in an
 * argument is ever interpreted. The caller only passes paths of files this package wrote.
 */
export const runFfmpeg: FfmpegRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      resolveFfmpeg().path,
      [...args],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          const tail = String(stderr).trim().split('\n').slice(-8).join('\n');
          reject(new Error(`ffmpeg failed: ${error.message}\n${tail}`));
        } else {
          resolve();
        }
      },
    );
  });

/** True when the ffmpeg `resolveFfmpeg` picks answers. */
export function hasFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      resolveFfmpeg(env).path,
      ['-hide_banner', '-version'],
      { windowsHide: true },
      (error) => resolve(!error),
    );
  });
}
