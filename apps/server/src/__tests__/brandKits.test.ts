import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadBrandKit } from '@social-autopilot/core/node';
import { isExampleKit, kitSource } from '../brand.js';
import {
  NEUTRAL_COLORS,
  activeDataFolderBrand,
  brandKitGaps,
  brandsDir,
  checkSlug,
  createBrandKit,
  listDataFolderBrands,
  readSettings,
  setActiveDataFolderBrand,
  slugFromName,
} from '../brandKits.js';
import { localConfig } from '../local.js';

/** Brand kits of the data folder (issue #45): created blank, made active, honestly reported. */
const ROOT = resolve(import.meta.dirname, '../../../..');
const EXAMPLE = resolve(ROOT, 'brands/example');

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'sa-brandkits-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const NEW = { name: 'Lumen Bakery', language: 'es-AR', timeZone: 'America/Argentina/Buenos_Aires' };

describe('creating a brand kit in the data folder', () => {
  it('starts from a blank skeleton that loads, not from the example, and makes it active', async () => {
    const created = await createBrandKit(dataDir, NEW, EXAMPLE);
    expect(created).toMatchObject({
      slug: 'lumen-bakery',
      name: 'Lumen Bakery',
      dir: join(brandsDir(dataDir), 'lumen-bakery'),
      active: true,
    });

    const kit = await loadBrandKit(created.dir);
    expect(kit.id).toBe('lumen-bakery');
    expect(kit.voice).toMatch(/^# Lumen Bakery: voice/);
    expect(kit.voice).toMatch(/TODO/);
    expect(kit.audiences).toEqual([
      expect.objectContaining({
        id: 'main',
        language: 'es-AR',
        description: expect.stringMatching(/^TODO/),
      }),
    ]);
    expect(kit.rules.banned_words).toEqual([]);
    expect(kit.rules.banned_claims).toEqual([]);
    // Nothing of the fictional example's brand: no name, no rules, no audiences.
    const text = readdirSync(created.dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))
      .join('\n');
    expect(text).not.toMatch(/Acme|plumb|acmeplumbing|Globex|Initech|homeowners/i);

    // The example's layouts, with neutral colours.
    const example = await loadBrandKit(EXAMPLE);
    expect(kit.templates.map((t) => t.id)).toEqual(example.templates.map((t) => t.id));
    for (const template of kit.templates) {
      expect(template.colors).toEqual(NEUTRAL_COLORS);
      const original = example.templates.find((t) => t.id === template.id);
      expect(template.layout).toEqual(original?.layout);
      expect(template.sizes).toEqual(original?.sizes);
    }

    expect(readSettings(dataDir)).toEqual({
      activeBrand: 'lumen-bakery',
      brands: { 'lumen-bakery': { name: 'Lumen Bakery', timeZone: NEW.timeZone } },
    });
    expect(activeDataFolderBrand(dataDir)).toMatchObject({ slug: 'lumen-bakery' });
    // Only the kit folder and the settings: nothing else in the data folder, no staging left.
    expect(readdirSync(dataDir).sort()).toEqual(['brands', 'settings.json']);
    expect(readdirSync(brandsDir(dataDir))).toEqual(['lumen-bakery']);
  });

  it('refuses a kit that exists, a bad language or a bad time zone', async () => {
    await createBrandKit(dataDir, NEW, EXAMPLE);
    await expect(createBrandKit(dataDir, NEW, EXAMPLE)).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      createBrandKit(dataDir, { ...NEW, slug: 'other', timeZone: 'Mars/Olympus' }, EXAMPLE),
    ).rejects.toThrow(/time zone/);
    await expect(
      createBrandKit(dataDir, { ...NEW, slug: 'other', language: 'not a language' }, EXAMPLE),
    ).rejects.toThrow(/language/);
    await expect(
      createBrandKit(dataDir, { ...NEW, slug: 'other', name: 'Two\nlines' }, EXAMPLE),
    ).rejects.toThrow(/one line/);
    expect(readdirSync(brandsDir(dataDir))).toEqual(['lumen-bakery']);
  });

  it('accepts only safe slugs: no path traversal, no reserved Windows names, not "example"', async () => {
    const unsafe = [
      '../escape',
      '..',
      '.',
      'a/b',
      'a\\b',
      '/etc',
      'C:',
      '.hidden',
      '-dash',
      'Upper',
      'con',
      'prn',
      'aux',
      'nul',
      'com1',
      'com9',
      'lpt1',
      'lpt9',
      'example',
      'a'.repeat(49),
      'tab\there',
      'dot.ted',
    ];
    for (const slug of unsafe) {
      expect(() => checkSlug(slug), slug).toThrow();
      await expect(createBrandKit(dataDir, { ...NEW, slug }, EXAMPLE), slug).rejects.toThrow();
    }
    expect(existsSync(brandsDir(dataDir)) ? readdirSync(brandsDir(dataDir)) : []).toEqual([]);
    expect(existsSync(join(dataDir, '..', 'escape'))).toBe(false);
    expect(existsSync(join(dataDir, 'settings.json'))).toBe(false);

    expect(slugFromName('Café Lumière & Co.')).toBe('cafe-lumiere-co');
    expect(slugFromName('CON')).toBe('con-brand');
    expect(slugFromName('Example')).toBe('example-brand');
    expect(checkSlug('com10')).toBe('com10');
    const created = await createBrandKit(dataDir, { ...NEW, name: 'Nul' }, EXAMPLE);
    expect(created.slug).toBe('nul-brand');
  });

  it('switches between the kits of the data folder; an unknown one is refused', async () => {
    await createBrandKit(dataDir, NEW, EXAMPLE);
    await createBrandKit(
      dataDir,
      { ...NEW, name: 'Second Shop', timeZone: 'Europe/Madrid' },
      EXAMPLE,
    );
    expect((await listDataFolderBrands(dataDir)).map((b) => [b.slug, b.name])).toEqual([
      ['lumen-bakery', 'Lumen Bakery'],
      ['second-shop', 'Second Shop'],
    ]);
    expect(activeDataFolderBrand(dataDir)?.slug).toBe('second-shop');
    await setActiveDataFolderBrand(dataDir, 'lumen-bakery');
    expect(activeDataFolderBrand(dataDir)?.slug).toBe('lumen-bakery');
    await expect(setActiveDataFolderBrand(dataDir, 'nope')).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(setActiveDataFolderBrand(dataDir, '../x')).rejects.toMatchObject({
      code: 'invalid',
    });
  });

  it('a broken settings file means no active brand, not a crash', async () => {
    await createBrandKit(dataDir, NEW, EXAMPLE);
    await writeFile(join(dataDir, 'settings.json'), '{ not json');
    expect(activeDataFolderBrand(dataDir)).toBeNull();
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeBrand: '../../etc' }));
    expect(activeDataFolderBrand(dataDir)).toBeNull();
  });
});

describe('which kit the app runs on', () => {
  it('the data folder’s active kit when BRAND_KIT_DIR is unset; an explicit BRAND_KIT_DIR wins', async () => {
    // Nothing created yet: the example (in development).
    expect(localConfig({ DATA_DIR: dataDir }).config.BRAND_KIT_DIR).toBeUndefined();

    const created = await createBrandKit(dataDir, NEW, EXAMPLE);
    const { config } = localConfig({ DATA_DIR: dataDir });
    expect(config).toMatchObject({
      BRAND_KIT_DIR: created.dir,
      BRAND_NAME: 'Lumen Bakery',
      PLAN_TIMEZONE: 'America/Argentina/Buenos_Aires',
    });
    expect(kitSource(created.dir, config.DATA_DIR)).toBe('data_folder');

    // The environment's own settings win, one by one.
    const explicit = localConfig({
      DATA_DIR: dataDir,
      BRAND_KIT_DIR: EXAMPLE,
      PLAN_TIMEZONE: 'UTC',
    }).config;
    expect(explicit.BRAND_KIT_DIR).toBe(EXAMPLE);
    expect(explicit.BRAND_NAME).toBeUndefined();
    expect(explicit.PLAN_TIMEZONE).toBe('UTC');
    expect(kitSource(EXAMPLE, explicit.DATA_DIR)).toBe('example');
    expect(isExampleKit(EXAMPLE)).toBe(true);
    expect(kitSource(join(dataDir, 'elsewhere'), dataDir)).toBe('configured');
    expect(
      localConfig({ DATA_DIR: dataDir, BRAND_NAME: 'Lumen', PLAN_TIMEZONE: 'Europe/Madrid' })
        .config,
    ).toMatchObject({
      BRAND_KIT_DIR: created.dir,
      BRAND_NAME: 'Lumen',
      PLAN_TIMEZONE: 'Europe/Madrid',
    });
  });
});

describe('is the kit filled in', () => {
  it('reports TODO markers, the placeholder audience and empty banned words as missing', async () => {
    const created = await createBrandKit(dataDir, NEW, EXAMPLE);
    const kit = await loadBrandKit(created.dir);
    const gaps = brandKitGaps(kit);
    expect(gaps).toHaveLength(3);
    expect(gaps[0]).toMatch(
      /^voice\.md still has \d+ TODO markers \(the introduction, Tone, Language/,
    );
    expect(gaps[1]).toMatch(/^audiences\.yaml has no audience described/);
    expect(gaps[2]).toMatch(/^rules\.yaml has no banned words or banned claims/);

    // One TODO left in voice.md is still missing.
    const voice = (await readFile(join(created.dir, 'voice.md'), 'utf8')).replace(/TODO: /g, '');
    expect(brandKitGaps({ ...kit, voice: `${voice}\n- TODO: one more\n` })[0]).toMatch(
      /1 TODO marker \(Examples\)/,
    );
    const filled = {
      voice,
      audiences: kit.audiences.map((a) => ({
        ...a,
        description: 'People who buy bread on weekdays.',
      })),
      rules: { ...kit.rules, banned_words: ['cheapest'] },
    };
    expect(brandKitGaps(filled)).toEqual([]);
    // A banned claim instead of a word is enough.
    expect(
      brandKitGaps({
        ...filled,
        rules: {
          ...kit.rules,
          banned_claims: [
            { id: 'g', pattern: 'guaranteed', flags: 'i', message: 'No guarantees.' },
          ],
        },
      }),
    ).toEqual([]);
    // The committed example is filled in (it is a complete, fictional kit).
    expect(brandKitGaps(await loadBrandKit(EXAMPLE))).toEqual([]);
  });
});
