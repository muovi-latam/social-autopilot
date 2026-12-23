import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandKitError, loadBrandKit } from '../loader.js';

const EXAMPLE = resolve(import.meta.dirname, '../../../../../brands/example');

let tmp: string | undefined;
afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const copyExample = async () => {
  tmp = await mkdtemp(join(tmpdir(), 'brand-kit-'));
  const dir = join(tmp, 'brand');
  await cp(EXAMPLE, dir, { recursive: true });
  return dir;
};

const issuesOf = async (dir: string) => {
  try {
    await loadBrandKit(dir);
  } catch (error) {
    if (error instanceof BrandKitError) return error.issues;
    throw error;
  }
  throw new Error('expected loadBrandKit to fail');
};

describe('loadBrandKit', () => {
  it('loads the example brand', async () => {
    const kit = await loadBrandKit(EXAMPLE);
    expect(kit.id).toBe('example');
    expect(kit.voice).toContain('Acme Plumbing');
    expect(kit.rules.banned_words).toContain('cheapest');
    expect(kit.rules.contact_data.url).toBe('allowlist');
    expect(kit.audiences.map((a) => a.id)).toEqual(['homeowners', 'property-managers']);
    expect(kit.templates.map((t) => t.id)).toEqual([
      'short-video',
      'single-headline',
      'tips-carousel',
    ]);
  });

  it('reports every missing file at once', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'brand-kit-'));
    const files = (await issuesOf(tmp)).map((i) => i.file);
    expect(files).toEqual(['voice.md', 'rules.yaml', 'audiences.yaml', 'templates/']);
  });

  it('reports invalid YAML and schema errors with file and path', async () => {
    const dir = await copyExample();
    await writeFile(
      join(dir, 'rules.yaml'),
      'banned_claims:\n  - id: x\n    pattern: "("\n    message: m\n',
    );
    await writeFile(join(dir, 'audiences.yaml'), 'audiences: [');
    const issues = await issuesOf(dir);
    expect(issues).toContainEqual(
      expect.objectContaining({ file: 'rules.yaml', path: 'banned_claims.0.pattern' }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        file: 'audiences.yaml',
        message: expect.stringMatching(/not valid YAML/),
      }),
    );
  });

  it('rejects unknown keys in rules.yaml', async () => {
    const dir = await copyExample();
    await writeFile(join(dir, 'rules.yaml'), 'skip_approval: true\n');
    const issues = await issuesOf(dir);
    expect(issues).toContainEqual(expect.objectContaining({ file: 'rules.yaml' }));
  });

  const template = {
    id: 'tips-carousel',
    name: 'x',
    format: 'carousel',
    sizes: { instagram: { width: 1080, height: 1350 } },
    text_slots: [{ id: 'title', max_chars: 40 }],
    colors: { background: '#FFFFFF', text: '#000000', accent: '#FF0000' },
    font: { family: 'Inter' },
    logo: { position: 'top-left' },
    slides: { min: 3, max: 5 },
  };
  const templateIssues = async (content: object) => {
    const dir = await copyExample();
    await writeFile(join(dir, 'templates', 'tips-carousel.json'), JSON.stringify(content));
    return (await issuesOf(dir)).filter((i) => i.file === 'templates/tips-carousel.json');
  };

  it('rejects a template whose id does not match its file name', async () => {
    const issues = await templateIssues({ ...template, id: 'other-id' });
    expect(issues.map((i) => i.path)).toEqual(['id']);
  });

  it('rejects a carousel without slides', async () => {
    const { slides: _slides, ...withoutSlides } = template;
    const issues = await templateIssues(withoutSlides);
    expect(issues.map((i) => i.path)).toEqual(['slides']);
  });
});
