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
/** Written by the running local app once it listens: where its API is. */
const APP_FILE = 'social-autopilot.app.json';

/** Who holds the data folder: the local app, or the assistant's MCP server (issue #45). */
export type LockRole = 'app' | 'mcp';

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
export function lockDataDir(dataDir: string, role: LockRole = 'app'): () => void {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, `${process.pid}\n${role}\n`, { flag: 'wx' });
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

/** The live holder of the data folder, or null when it is free (or held by a dead process). */
export function readDataDirLock(dataDir: string): { pid: number; role: LockRole } | null {
  let text: string;
  try {
    text = readFileSync(path.join(dataDir, LOCK_FILE), 'utf8');
  } catch {
    return null;
  }
  const [pidLine, roleLine] = text.split('\n');
  const pid = Number.parseInt(pidLine ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0 || !isRunning(pid)) return null;
  return { pid, role: roleLine?.trim() === 'mcp' ? 'mcp' : 'app' };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * lockDataDir, waiting up to `waitMs` while the assistant's MCP server holds the folder: it
 * holds it only while it works and gives it back after a few idle seconds, so the local app
 * starting meanwhile waits rather than failing.
 */
export async function lockDataDirWaiting(
  dataDir: string,
  role: LockRole,
  waitMs: number,
): Promise<() => void> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      return lockDataDir(dataDir, role);
    } catch (error) {
      const holder = readDataDirLock(dataDir);
      if (!holder || holder.role !== 'mcp' || Date.now() >= until) throw error;
      await sleep(250);
    }
  }
}

export interface RunningAppInfo {
  pid: number;
  /** The local app's address on this computer, e.g. http://127.0.0.1:3000. */
  url: string;
}

/** Records where the running local app listens; returns its removal. */
export function writeAppInfo(dataDir: string, info: RunningAppInfo): () => void {
  const file = path.join(dataDir, APP_FILE);
  writeFileSync(file, JSON.stringify(info));
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    process.off('exit', remove);
    rmSync(file, { force: true });
  };
  process.once('exit', remove);
  return remove;
}

/** The running local app holding the folder, or null (not running, or not listening yet). */
export function readAppInfo(dataDir: string): RunningAppInfo | null {
  const holder = readDataDirLock(dataDir);
  if (!holder || holder.role !== 'app') return null;
  try {
    const info = JSON.parse(readFileSync(path.join(dataDir, APP_FILE), 'utf8')) as RunningAppInfo;
    if (info.pid !== holder.pid || typeof info.url !== 'string') return null;
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(info.url)) return null;
    return info;
  } catch {
    return null;
  }
}
