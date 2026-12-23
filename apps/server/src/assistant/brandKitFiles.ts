import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import type { BrandKitIssue } from '@social-autopilot/core/node';
import { BrandKitError, loadBrandKit } from '@social-autopilot/core/node';
import { StoreError } from '../store/errors.js';

/**
 * Reading and writing the brand kit's files for the company's assistant (issue #45). A write is
 * validated first by the brand kit's own loader, on a copy of the folder with the change in it;
 * only a kit that loads is written, and the problems are returned otherwise. Only the kit's own
 * files can be named, so nothing outside the folder is ever written.
 */

/** voice.md, rules.yaml, audiences.yaml or templates/<id>.json. */
export const BRAND_KIT_FILE =
  /^(voice\.md|rules\.yaml|audiences\.yaml|templates\/[a-z0-9][a-z0-9-]{0,62}\.json)$/;
export const MAX_BRAND_FILE_BYTES = 200_000;

export interface BrandKitFiles {
  dir: string;
  voice: string;
  rules: string;
  audiences: string;
  /** Template id → the file's JSON text. */
  templates: Record<string, string>;
}

const readOr = (path: string) => readFile(path, 'utf8').catch(() => '');

export async function readBrandKitFiles(dir: string): Promise<BrandKitFiles> {
  const root = resolve(dir);
  const names = await readdir(join(root, 'templates')).catch(() => [] as string[]);
  const templates: Record<string, string> = {};
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    templates[name.slice(0, -'.json'.length)] = await readOr(join(root, 'templates', name));
  }
  return {
    dir: root,
    voice: await readOr(join(root, 'voice.md')),
    rules: await readOr(join(root, 'rules.yaml')),
    audiences: await readOr(join(root, 'audiences.yaml')),
    templates,
  };
}

/** The file's absolute path, refused unless it is one of the kit's files inside the folder. */
export function brandKitPath(dir: string, file: string): string {
  if (!BRAND_KIT_FILE.test(file)) {
    throw new StoreError(
      'invalid',
      'file must be voice.md, rules.yaml, audiences.yaml or templates/<id>.json (lowercase id)',
    );
  }
  const root = resolve(dir);
  const target = resolve(root, file);
  const rel = relative(root, target);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(root, rel) !== target) {
    throw new StoreError('invalid', 'file must be inside the brand kit folder');
  }
  return target;
}

export type BrandKitWrite =
  { ok: true; file: string } | { ok: false; file: string; issues: BrandKitIssue[] };

/** Validates the kit with the change on a copy, then writes the one file (atomically). */
export async function writeBrandKitFile(
  dir: string,
  file: string,
  content: string,
): Promise<BrandKitWrite> {
  const target = brandKitPath(dir, file);
  if (Buffer.byteLength(content, 'utf8') > MAX_BRAND_FILE_BYTES) {
    throw new StoreError('invalid', `content is over ${MAX_BRAND_FILE_BYTES} bytes`);
  }
  const root = resolve(dir);
  const scratch = await mkdtemp(join(tmpdir(), 'social-autopilot-kit-'));
  const copy = join(scratch, 'kit');
  try {
    await cp(root, copy, { recursive: true });
    await writeFile(join(copy, relative(root, target)), content, 'utf8');
    try {
      await loadBrandKit(copy);
    } catch (error) {
      if (error instanceof BrandKitError) return { ok: false, file, issues: error.issues };
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, target);
  return { ok: true, file };
}
