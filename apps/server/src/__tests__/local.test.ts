import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { localConfig, startLocalApp } from '../local.js';

/**
 * The local app (`social-autopilot start`) on a fresh data folder: the embedded database, the
 * migrations, the worker and the API with the web app, in one process. No model keys: nothing
 * paid can run.
 */
const root = mkdtempSync(join(tmpdir(), 'sa-local-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });

function webDir(): string {
  const dir = join(root, 'web');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>social-autopilot</title>');
  return dir;
}

describe('local app', () => {
  it('keeps the media library in the data folder, on 127.0.0.1 only', () => {
    const dataDir = join(root, 'settings');
    const { config, notes } = localConfig({ DATA_DIR: dataDir, HOST: '0.0.0.0', PORT: '4123' });
    expect(config).toMatchObject({
      DATA_DIR: resolve(dataDir),
      MEDIA_DIR: join(resolve(dataDir), 'media'),
      HOST: '127.0.0.1',
      APP_URL: 'http://127.0.0.1:4123',
    });
    expect(notes.join('\n')).toMatch(/HOST=0\.0\.0\.0 is ignored/);
    expect(localConfig({ DATA_DIR: dataDir, MEDIA_DIR: '/srv/media' }).config.MEDIA_DIR).toBe(
      '/srv/media',
    );
  });

  it('starts on a fresh data folder, answers, stops, and starts again on the same folder', async () => {
    const dataDir = join(root, 'data');
    const env = {
      DATA_DIR: dataDir,
      PORT: String(await freePort()),
      NODE_ENV: 'development',
      PLAN_TIMEZONE: 'UTC',
    };
    const quiet = { log: () => undefined, warn: () => undefined, httpLog: false, webDir: webDir() };

    const first = await startLocalApp({ env, ...quiet });
    try {
      expect(first.database).toBe(`embedded Postgres in ${resolve(dataDir)}`);
      const health = await fetch(`${first.url}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok', database: 'up' });
      const page = await fetch(`${first.url}/`);
      expect(await page.text()).toContain('<title>social-autopilot</title>');
      expect(await (await fetch(`${first.url}/api/brand`)).json()).toMatchObject({
        slug: 'example',
      });
      // One process at a time on a data folder.
      await expect(startLocalApp({ env, ...quiet })).rejects.toThrow(/in use/);
    } finally {
      await first.stop();
    }
    expect(existsSync(join(dataDir, 'postgres'))).toBe(true);
    expect(existsSync(join(dataDir, 'social-autopilot.lock'))).toBe(false);

    const second = await startLocalApp({ env, ...quiet });
    try {
      expect((await fetch(`${second.url}/api/health`)).status).toBe(200);
      // The brand row created on the first start is still there.
      expect(await (await fetch(`${second.url}/api/brand`)).json()).toMatchObject({
        slug: 'example',
      });
    } finally {
      await second.stop();
    }
  }, 120_000);
});
