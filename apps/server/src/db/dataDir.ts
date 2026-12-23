import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * The local app's data folder: the embedded database (`postgres/`) and, unless MEDIA_DIR says
 * otherwise, the media library (`media/`). Back it up as a whole while the app is stopped.
 */
export const APP_FOLDER = 'social-autopilot';

/**
 * Where the system keeps an application's data for the user: `~/Library/Application Support`
 * on macOS, `%APPDATA%` on Windows, `$XDG_DATA_HOME` (or `~/.local/share`) elsewhere.
 */
export function defaultDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', APP_FOLDER);
  }
  if (platform === 'win32') {
    return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), APP_FOLDER);
  }
  const xdg = env.XDG_DATA_HOME;
  // The XDG spec ignores a relative XDG_DATA_HOME.
  const base = xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.local', 'share');
  return path.posix.join(base, APP_FOLDER);
}

/** DATA_DIR, or the system's default; absolute. */
export const resolveDataDir = (configured: string | undefined) =>
  path.resolve(configured ?? defaultDataDir());

/** The embedded database's folder inside the data folder. */
export const embeddedDatabaseDir = (dataDir: string) => path.join(dataDir, 'postgres');

/** The media library's folder inside the data folder (the default MEDIA_DIR of the local app). */
export const localMediaDir = (dataDir: string) => path.join(dataDir, 'media');

const LOCK_FILE = 'social-autopilot.lock';

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes the data folder for this process: the embedded database must be opened by one process
 * at a time, or its files are corrupted. A lock left by a process that is no longer running is
 * taken over. Returns the release.
 */
export function lockDataDir(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off('exit', release);
        rmSync(file, { force: true });
      };
      process.once('exit', release);
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let pid = Number.NaN;
      try {
        pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
      } catch {
        // Removed in between: try again.
      }
      if (Number.isInteger(pid) && pid > 0 && isRunning(pid)) {
        throw new Error(
          `the data folder ${dataDir} is in use by another social-autopilot (process ${pid}). ` +
            `Stop it first; if it is not running, delete ${file}.`,
          { cause: error },
        );
      }
      rmSync(file, { force: true });
    }
  }
  throw new Error(`could not lock the data folder ${dataDir}`);
}
