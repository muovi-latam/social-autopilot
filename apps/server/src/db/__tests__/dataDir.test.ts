import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultDataDir, lockDataDir } from '../dataDir.js';

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-data-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('data folder', () => {
  it("is the system's folder for app data", () => {
    expect(defaultDataDir('darwin', {}, '/Users/ana')).toBe(
      '/Users/ana/Library/Application Support/social-autopilot',
    );
    expect(
      defaultDataDir('win32', { APPDATA: 'C:\\Users\\ana\\AppData\\Roaming' }, 'C:\\Users\\ana'),
    ).toBe('C:\\Users\\ana\\AppData\\Roaming\\social-autopilot');
    expect(defaultDataDir('win32', {}, 'C:\\Users\\ana')).toBe(
      'C:\\Users\\ana\\AppData\\Roaming\\social-autopilot',
    );
    expect(defaultDataDir('linux', { XDG_DATA_HOME: '/data/ana' }, '/home/ana')).toBe(
      '/data/ana/social-autopilot',
    );
    expect(defaultDataDir('linux', {}, '/home/ana')).toBe(
      '/home/ana/.local/share/social-autopilot',
    );
    // The XDG spec ignores a relative value.
    expect(defaultDataDir('linux', { XDG_DATA_HOME: 'rel' }, '/home/ana')).toBe(
      '/home/ana/.local/share/social-autopilot',
    );
  });

  it('is held by one process at a time; a lock left by a stopped process is taken over', () => {
    const dir = tempDir();
    const release = lockDataDir(dir);
    expect(() => lockDataDir(dir)).toThrow(/in use by another social-autopilot/);
    release();
    expect(existsSync(join(dir, 'social-autopilot.lock'))).toBe(false);

    // A process that has exited: its id is free.
    const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
    writeFileSync(join(dir, 'social-autopilot.lock'), String(exited.stdout));
    const again = lockDataDir(dir);
    again();
  });
});
