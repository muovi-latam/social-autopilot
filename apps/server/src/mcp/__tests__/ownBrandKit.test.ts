import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { assistantRuntime, createAssistantOps, runTool } from '../../assistant/operations.js';
import type { ToolResult } from '../../assistant/operations.js';
import { brandsDir, readSettings } from '../../brandKits.js';
import { localConfig } from '../../local.js';
import { createRuntime } from '../../runtime.js';
import { createApiServer } from '../../server.js';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';

/**
 * Starting a brand kit of one's own with no terminal (issue #45): the `create_brand_kit` tool
 * and the Set up page's button, the honest brand step, and `update_brand_kit` on the new kit.
 */
const getDb = useTestDatabase();
const ROOT = resolve(import.meta.dirname, '../../../../..');
const EXAMPLE = resolve(ROOT, 'brands/example');

let dataDir: string;
let exampleBefore: string[];
const readExample = async () =>
  Promise.all(
    ['voice.md', 'rules.yaml', 'audiences.yaml'].map((f) => readFile(join(EXAMPLE, f), 'utf8')),
  );

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sa-own-kit-'));
  exampleBefore = await readExample();
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
  // The committed example is never changed by any of this.
  expect(await readExample()).toEqual(exampleBefore);
});

/** The settings of the extension: a data folder, nothing else (no BRAND_KIT_DIR). */
const envFor = (extra: Record<string, string> = {}) => ({
  DATA_DIR: dataDir,
  NODE_ENV: 'development',
  MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
  SOURCES_CONFIG: join(dataDir, 'sources.yaml'),
  PORT: '3998',
  ...extra,
});

async function opsFor(env: Record<string, string>) {
  // The settings are read again each time, as the app does when it starts on a new brand.
  const runtime = await createRuntime(localConfig(env).config, getDb(), {
    env: {},
    log: () => undefined,
    warn: () => undefined,
  });
  return { runtime, ops: createAssistantOps(assistantRuntime(runtime)) };
}

const data = (result: ToolResult) => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const brandStep = (status: Record<string, unknown>) =>
  (status.steps as { id: string; done: boolean; detail: string }[]).find((s) => s.id === 'brand');

describeWithDb('a brand kit of your own, with no terminal', () => {
  it('on the example: setup says missing, update_brand_kit refuses and points to create_brand_kit', async () => {
    const { ops } = await opsFor(envFor());
    const status = data(await runTool(ops, 'setup_status', {}));
    expect(status.brand).toMatchObject({ slug: 'example', isExample: true, source: 'example' });
    expect(status.brand.missing).toEqual([expect.stringMatching(/no brand kit of your own yet/)]);
    expect(brandStep(status)).toMatchObject({ done: false });
    expect(brandStep(status)?.detail).toMatch(/create_brand_kit/);
    expect(status.next).toBe('brand');

    const refused = await runTool(ops, 'update_brand_kit', { file: 'voice.md', content: '# x\n' });
    expect(refused).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(JSON.stringify(refused)).toMatch(/create_brand_kit/);
    expect(JSON.stringify(refused)).not.toMatch(/BRAND_KIT_DIR/);
  });

  it('create_brand_kit, then setup_status reports the brand step missing with the reasons until it is filled in', async () => {
    const first = await opsFor(envFor());
    const created = data(
      await runTool(first.ops, 'create_brand_kit', {
        name: 'Lumen Bakery',
        language: 'es-AR',
        timeZone: 'America/Argentina/Buenos_Aires',
      }),
    );
    expect(created).toMatchObject({
      slug: 'lumen-bakery',
      dir: join(brandsDir(dataDir), 'lumen-bakery'),
      active: true,
      // A runtime with no restart hook says when it applies.
      applies: 'restart_required',
    });
    expect(created.next).toMatch(/update_brand_kit/);

    // The app started again (or the MCP server's next call) runs on the new kit.
    const { runtime, ops } = await opsFor(envFor());
    expect(runtime.brand.brand).toMatchObject({ slug: 'lumen-bakery', name: 'Lumen Bakery' });
    expect(runtime.config.PLAN_TIMEZONE).toBe('America/Argentina/Buenos_Aires');
    let status = data(await runTool(ops, 'setup_status', {}));
    expect(status.brand).toMatchObject({
      slug: 'lumen-bakery',
      isExample: false,
      source: 'data_folder',
    });
    expect(status.brand.missing).toHaveLength(3);
    expect(status.brand.missing.join('\n')).toMatch(/voice\.md still has \d+ TODO/);
    expect(brandStep(status)).toMatchObject({ done: false });
    expect(brandStep(status)?.detail).toMatch(/not filled in yet/);
    expect(status.next).toBe('brand');

    const kit = data(await runTool(ops, 'get_brand_kit', {}));
    expect(kit).toMatchObject({ isExample: false, source: 'data_folder' });
    expect(kit.missing).toHaveLength(3);

    // update_brand_kit writes the new kit, through the same validation.
    const voice =
      '# Lumen Bakery: voice\n\nA neighbourhood bakery (fictional).\n\n## Tone\n\n- Warm, short.\n';
    expect(
      data(await runTool(ops, 'update_brand_kit', { file: 'voice.md', content: voice })),
    ).toMatchObject({
      written: 'voice.md',
      missing: [expect.stringMatching(/audiences/), expect.stringMatching(/rules/)],
    });
    expect(await readFile(join(created.dir as string, 'voice.md'), 'utf8')).toBe(voice);
    const broken = await runTool(ops, 'update_brand_kit', {
      file: 'audiences.yaml',
      content: 'audiences: []\n',
    });
    expect(broken).toMatchObject({ ok: false, error: { code: 'invalid' } });
    for (const file of [
      '../escape.md',
      '../../settings.json',
      'templates/../../x.json',
      '/etc/hosts',
    ]) {
      expect((await runTool(ops, 'update_brand_kit', { file, content: 'x' })).ok, file).toBe(false);
    }
    expect((await readdir(dataDir)).sort()).toEqual(['brands', 'settings.json']);
    expect(await readdir(brandsDir(dataDir))).toEqual(['lumen-bakery']);

    data(
      await runTool(ops, 'update_brand_kit', {
        file: 'audiences.yaml',
        content:
          'audiences:\n  - id: neighbours\n    description: People who live nearby and buy bread on weekdays.\n    platforms: [instagram]\n    language: es-AR\n',
      }),
    );
    const filled = data(
      await runTool(ops, 'update_brand_kit', {
        file: 'rules.yaml',
        content: 'banned_words: [cheapest]\n',
      }),
    );
    expect(filled.missing).toEqual([]);
    status = data(await runTool(ops, 'setup_status', {}));
    expect(status.brand.missing).toEqual([]);
    expect(brandStep(status)).toMatchObject({ done: true });
  });

  it('an explicit BRAND_KIT_DIR wins: the new kit is created but not used, and says so', async () => {
    const own = join(dataDir, 'elsewhere', 'acme');
    await cp(EXAMPLE, own, { recursive: true });
    const { ops } = await opsFor(envFor({ BRAND_KIT_DIR: own }));
    const created = data(
      await runTool(ops, 'create_brand_kit', {
        name: 'Lumen Bakery',
        language: 'es-AR',
        timeZone: 'UTC',
      }),
    );
    expect(created).toMatchObject({ applies: 'restart_required' });
    expect(created.note).toMatch(/BRAND_KIT_DIR is set .* and wins/);
    expect(readSettings(dataDir).activeBrand).toBe('lumen-bakery');
    const again = await opsFor(envFor({ BRAND_KIT_DIR: own }));
    expect(again.runtime.brand.brand.slug).toBe('acme');
    expect(data(await runTool(again.ops, 'setup_status', {})).brand.source).toBe('configured');
  });

  it('refuses unsafe slugs through the tool too', async () => {
    const { ops } = await opsFor(envFor());
    for (const slug of ['../x', 'con', 'example', 'A']) {
      const result = await runTool(ops, 'create_brand_kit', {
        name: 'X',
        slug,
        language: 'en',
        timeZone: 'UTC',
      });
      expect(result.ok, slug).toBe(false);
    }
    expect((await readdir(dataDir)).filter((n) => n !== 'media')).toEqual([]);
  });

  it('the dashboard: "Start your brand", the brand kits list and the switch', async () => {
    const changes: string[] = [];
    const runtime = await createRuntime(localConfig(envFor()).config, getDb(), {
      env: {},
      log: () => undefined,
      warn: () => undefined,
      onBrandChange: () => {
        changes.push('changed');
        return 'restarting';
      },
    });
    const app = createApiServer(runtime.config, getDb(), runtime, { logger: false });
    const headers = { host: '127.0.0.1:3998', 'x-social-autopilot-client': 'web' };
    try {
      const listed = await app.inject({ method: 'GET', url: '/brands', headers });
      expect(listed.json()).toMatchObject({
        active: 'example',
        source: 'example',
        brands: [],
        canSwitch: true,
      });
      const noHeader = await app.inject({
        method: 'POST',
        url: '/brands',
        headers: { host: '127.0.0.1:3998' },
        payload: { name: 'Lumen Bakery', language: 'es-AR', timeZone: 'UTC' },
      });
      expect(noHeader.statusCode).toBe(403);
      const created = await app.inject({
        method: 'POST',
        url: '/brands',
        headers,
        payload: { name: 'Lumen Bakery', language: 'es-AR', timeZone: 'UTC' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ slug: 'lumen-bakery', applies: 'restarting' });
      const second = await app.inject({
        method: 'POST',
        url: '/brands',
        headers,
        payload: { name: 'Second Shop', language: 'en-US', timeZone: 'Europe/Madrid' },
      });
      expect(second.statusCode).toBe(201);
      expect(changes).toEqual(['changed', 'changed']);
      expect((await app.inject({ method: 'GET', url: '/brands', headers })).json().brands).toEqual([
        { slug: 'lumen-bakery', name: 'Lumen Bakery', active: false },
        { slug: 'second-shop', name: 'Second Shop', active: false },
      ]);
      const switched = await app.inject({
        method: 'POST',
        url: '/brands/active',
        headers,
        payload: { slug: 'lumen-bakery' },
      });
      expect(switched.json()).toMatchObject({ slug: 'lumen-bakery', applies: 'restarting' });
      expect(readSettings(dataDir).activeBrand).toBe('lumen-bakery');
      const unknown = await app.inject({
        method: 'POST',
        url: '/brands/active',
        headers,
        payload: { slug: '../../x' },
      });
      expect(unknown.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
