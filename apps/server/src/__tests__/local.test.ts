import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { localConfig, startLocalApp } from '../local.js';
import { memorySecretStore } from '../secrets/store.js';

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

/** True when any file under `dir` contains `text`. */
const anyFileContains = (dir: string, text: string): boolean =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).some(
    (e) => e.isFile() && readFileSync(join(e.parentPath, e.name)).includes(text),
  );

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

  it('starts on a fresh data folder, answers, stops, and starts again on the same folder, with its keys in the keychain', async () => {
    const dataDir = join(root, 'data');
    const env = {
      DATA_DIR: dataDir,
      PORT: String(await freePort()),
      NODE_ENV: 'development',
      PLAN_TIMEZONE: 'UTC',
    };
    // The keychain, in memory: the test never touches the machine's.
    const secrets = memorySecretStore();
    const quiet = {
      log: () => undefined,
      warn: () => undefined,
      httpLog: false,
      webDir: webDir(),
      secrets,
    };

    const first = await startLocalApp({ env, ...quiet });
    const key = secrets.values.get('TOKEN_ENCRYPTION_KEY');
    const mediaSecret = secrets.values.get('MEDIA_URL_SECRET');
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
      // Generated on the first start, used by the app, never returned by the API.
      expect(key).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(mediaSecret?.length).toBeGreaterThanOrEqual(32);
      expect(first.config.TOKEN_ENCRYPTION_KEY).toBe(key);
      for (const path of ['/api/connections', '/api/brand', '/api/health']) {
        const body = await (await fetch(`${first.url}${path}`)).text();
        expect(body).not.toContain(key);
        expect(body).not.toContain(mediaSecret);
      }
      // One process at a time on a data folder.
      await expect(startLocalApp({ env, ...quiet })).rejects.toThrow(/in use/);
    } finally {
      await first.stop();
    }
    expect(existsSync(join(dataDir, 'postgres'))).toBe(true);
    expect(existsSync(join(dataDir, 'social-autopilot.lock'))).toBe(false);
    // The keys stay in the keychain: nothing in the data folder holds them.
    expect(anyFileContains(dataDir, key ?? '')).toBe(false);
    expect(anyFileContains(dataDir, mediaSecret ?? '')).toBe(false);

    const second = await startLocalApp({ env, ...quiet });
    try {
      expect((await fetch(`${second.url}/api/health`)).status).toBe(200);
      // The same keys again: nothing regenerated.
      expect(second.config.TOKEN_ENCRYPTION_KEY).toBe(key);
      expect(secrets.values.get('MEDIA_URL_SECRET')).toBe(mediaSecret);
      // The brand row created on the first start is still there.
      expect(await (await fetch(`${second.url}/api/brand`)).json()).toMatchObject({
        slug: 'example',
      });
    } finally {
      await second.stop();
    }
  }, 120_000);

  it('"Start your brand" and the brand switch: the app starts again on the new brand, on the same address', async () => {
    const dataDir = join(root, 'brands-data');
    const env = {
      DATA_DIR: dataDir,
      PORT: String(await freePort()),
      NODE_ENV: 'development',
      USE_KEYCHAIN: 'false',
    };
    const app = await startLocalApp({
      env,
      log: () => undefined,
      warn: () => undefined,
      httpLog: false,
      webDir: webDir(),
      secrets: memorySecretStore(),
    });
    const post = (path: string, body: unknown) =>
      fetch(`${app.url}/api${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-social-autopilot-client': 'web' },
        body: JSON.stringify(body),
      });
    const brandIs = async (slug: string) => {
      for (let i = 0; i < 200; i++) {
        try {
          const brand = (await (await fetch(`${app.url}/api/brand`)).json()) as { slug?: string };
          if (brand.slug === slug) return true;
        } catch {
          // Starting again.
        }
        await new Promise((done) => setTimeout(done, 100));
      }
      return false;
    };
    try {
      expect(await brandIs('example')).toBe(true);
      const created = await post('/brands', {
        name: 'Lumen Bakery',
        language: 'es-AR',
        timeZone: 'America/Argentina/Buenos_Aires',
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ slug: 'lumen-bakery', applies: 'restarting' });
      expect(await brandIs('lumen-bakery')).toBe(true);
      expect(app.config.PLAN_TIMEZONE).toBe('America/Argentina/Buenos_Aires');
      const setup = (await (await fetch(`${app.url}/api/setup`)).json()) as {
        brand: { source: string; missing: string[] };
        steps: { id: string; done: boolean }[];
      };
      expect(setup.brand.source).toBe('data_folder');
      expect(setup.brand.missing.length).toBe(3);
      expect(setup.steps.find((s) => s.id === 'brand')?.done).toBe(false);

      expect(
        (await post('/brands', { name: 'Second Shop', language: 'en', timeZone: 'UTC' })).status,
      ).toBe(201);
      expect(await brandIs('second-shop')).toBe(true);
      const switched = await post('/brands/active', { slug: 'lumen-bakery' });
      expect(await switched.json()).toMatchObject({ applies: 'restarting' });
      expect(await brandIs('lumen-bakery')).toBe(true);
      const kits = (await (await fetch(`${app.url}/api/brands`)).json()) as {
        brands: { slug: string; active: boolean }[];
      };
      expect(kits.brands).toEqual([
        { slug: 'lumen-bakery', name: 'Lumen Bakery', active: true },
        { slug: 'second-shop', name: 'Second Shop', active: false },
      ]);
      // The MCP server still finds the app where it listens.
      expect(
        JSON.parse(readFileSync(join(dataDir, 'social-autopilot.app.json'), 'utf8')),
      ).toMatchObject({
        url: app.url,
      });
    } finally {
      await app.stop();
    }
    expect(existsSync(join(dataDir, 'social-autopilot.lock'))).toBe(false);
  }, 120_000);
});
