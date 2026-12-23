import { execFile } from 'node:child_process';
import type { FfmpegRunner } from './types.js';

/**
 * Runs the ffmpeg binary found on PATH with a fixed argument array: no shell, so nothing in an
 * argument is ever interpreted. The caller only passes paths of files this package wrote.
 */
export const runFfmpeg: FfmpegRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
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

/** True when an ffmpeg binary answers on PATH. */
export function hasFfmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-version'], (error) => resolve(!error));
  });
}
