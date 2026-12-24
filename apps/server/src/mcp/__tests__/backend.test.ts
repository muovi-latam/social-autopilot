import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lockDataDirWaiting } from '../../db/dataDir.js';
import { localConfig } from '../../local.js';
import { createBackend } from '../backend.js';

const ROOT = resolve(import.meta.dirname, '../../../../..');

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sa-mcp-backend-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const configFor = (dir: string) =>
  localConfig({
    DATA_DIR: dir,
    NODE_ENV: 'development',
    BRAND_KIT_DIR: resolve(ROOT, 'brands/example'),
    MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
    SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
    PORT: '3999',
  }).config;

describe('MCP backend: the running app or the data folder', () => {
  it('talks to the running app when it holds the data folder', async () => {
    // This test process plays the running app: a live pid, role app, and where it listens.
    await writeFile(join(dataDir, 'social-autopilot.lock'), `${process.pid}\napp\n`);
    await writeFile(
      join(dataDir, 'social-autopilot.app.json'),
      JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:4123' }),
    );
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const backend = createBackend({
      config: configFor(dataDir),
      env: {},
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
        return Response.json({ ok: true, data: { from: 'app' } });
      },
    });
    expect(await backend.call('setup_status', {})).toEqual({ ok: true, data: { from: 'app' } });
    expect(backend.lastRoute()).toBe('app');
    expect(seen).toEqual([
      {
        url: 'http://127.0.0.1:4123/api/assistant/tools/setup_status',
        headers: expect.objectContaining({ 'x-social-autopilot-client': 'mcp' }),
      },
    ]);
    await backend.close();
  });

  it('says so when the app holds the folder but does not say where it listens', async () => {
    await writeFile(join(dataDir, 'social-autopilot.lock'), `${process.pid}\napp\n`);
    const backend = createBackend({ config: configFor(dataDir), env: {}, appStartWaitMs: 300 });
    const result = await backend.call('setup_status', {});
    expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(JSON.stringify(result)).toMatch(/does not say where it listens/);
    await backend.close();
  });

  it('opens the folder itself when the app is not running, and gives it back when idle', async () => {
    const backend = createBackend({
      config: configFor(dataDir),
      env: {},
      idleMs: 200,
      log: () => undefined,
    });
    const result = await backend.call('setup_status', {});
    expect(result).toMatchObject({
      ok: true,
      data: { brand: { slug: 'example', isExample: true } },
    });
    expect(backend.lastRoute()).toBe('direct');
    expect(await readFile(join(dataDir, 'social-autopilot.lock'), 'utf8')).toBe(
      `${process.pid}\nmcp\n`,
    );
    // The app starting now waits for the MCP server to give the folder back.
    const started = Date.now();
    const release = await lockDataDirWaiting(dataDir, 'app', 20_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(await readFile(join(dataDir, 'social-autopilot.lock'), 'utf8')).toBe(
      `${process.pid}\napp\n`,
    );
    release();
    expect(existsSync(join(dataDir, 'social-autopilot.lock'))).toBe(false);
    await backend.close();
  }, 60_000);

  it('after create_brand_kit, the next call opens the folder on the new brand', async () => {
    const env = {
      DATA_DIR: dataDir,
      NODE_ENV: 'development',
      MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
      SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
      PORT: '3999',
    };
    const backend = createBackend({
      config: localConfig(env).config,
      reloadConfig: () => localConfig(env).config,
      env: {},
      idleMs: 60_000,
      log: () => undefined,
    });
    try {
      expect(await backend.call('setup_status', {})).toMatchObject({
        ok: true,
        data: { brand: { slug: 'example', isExample: true } },
      });
      expect(
        await backend.call('create_brand_kit', {
          name: 'Lumen Bakery',
          language: 'es-AR',
          timeZone: 'UTC',
        }),
      ).toMatchObject({ ok: true, data: { slug: 'lumen-bakery', applies: 'next_call' } });
      const status = await backend.call('setup_status', {});
      expect(status).toMatchObject({
        ok: true,
        data: { brand: { slug: 'lumen-bakery', source: 'data_folder' } },
      });
      const missing = (status as { data: { brand: { missing: string[] } } }).data.brand.missing;
      expect(missing).toHaveLength(3);
    } finally {
      await backend.close();
    }
  }, 60_000);

  it('starts the dashboard for a tool that sends a person there, then sends every call to it', async () => {
    const seen: string[] = [];
    let starts = 0;
    let stops = 0;
    const backend = createBackend({
      config: configFor(dataDir),
      env: {},
      idleMs: 200,
      log: () => undefined,
      startDashboard: async () => {
        starts++;
        // The data folder was given back before the app opens it.
        expect(existsSync(join(dataDir, 'social-autopilot.lock'))).toBe(false);
        return {
          url: 'http://127.0.0.1:4555',
          stop: async () => {
            stops++;
          },
        };
      },
      fetch: async (input) => {
        seen.push(String(input));
        return Response.json({ ok: true, data: { from: 'dashboard' } });
      },
    });
    // A read-only tool does not need it: the folder, directly.
    expect(await backend.call('setup_status', {})).toMatchObject({ ok: true });
    expect(backend.lastRoute()).toBe('direct');
    expect(starts).toBe(0);
    expect(await backend.call('request_approval', { postId: 'x' })).toEqual({
      ok: true,
      data: { from: 'dashboard' },
    });
    expect(backend.lastRoute()).toBe('app');
    expect(await backend.call('setup_status', {})).toEqual({
      ok: true,
      data: { from: 'dashboard' },
    });
    expect(starts).toBe(1);
    expect(seen).toEqual([
      'http://127.0.0.1:4555/api/assistant/tools/request_approval',
      'http://127.0.0.1:4555/api/assistant/tools/setup_status',
    ]);
    await backend.close();
    expect(stops).toBe(1);
  }, 60_000);

  it('runs on the folder when the dashboard cannot start, and does not retry it', async () => {
    let starts = 0;
    const logs: string[] = [];
    const backend = createBackend({
      config: configFor(dataDir),
      env: {},
      idleMs: 200,
      log: (m) => logs.push(m),
      startDashboard: async () => {
        starts++;
        throw new Error('port trouble');
      },
    });
    const result = await backend.call('request_approval', { postId: 'missing' });
    // The folder answered (the post does not exist), not the dashboard.
    expect(result).toMatchObject({ ok: false });
    expect(backend.lastRoute()).toBe('direct');
    await backend.call('request_approval', { postId: 'missing' });
    expect(starts).toBe(1);
    expect(logs.join('\n')).toMatch(/could not start the dashboard \(port trouble\)/);
    await backend.close();
  }, 60_000);
});
