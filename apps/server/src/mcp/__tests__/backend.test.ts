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
});
