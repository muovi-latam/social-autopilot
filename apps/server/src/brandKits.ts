import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { BrandKit } from '@social-autopilot/core';
import { loadBrandKit } from '@social-autopilot/core/node';
import { StoreError } from './store/errors.js';

/**
 * Brand kits kept in the data folder (issue #45): someone who runs only the Claude Desktop
 * extension has no terminal to copy the example kit and set BRAND_KIT_DIR, so the app starts a
 * kit of their own there, from a blank skeleton (never the example's text), and makes it the
 * active brand. An explicit BRAND_KIT_DIR still wins.
 *
 *   <DATA_DIR>/brands/<slug>/   voice.md, rules.yaml, audiences.yaml, templates/*.json
 *   <DATA_DIR>/settings.json    { "activeBrand": "<slug>", "brands": { "<slug>": { name, timeZone } } }
 *
 * The skeleton loads (so the app runs on it at once) but is not filled in: its TODO markers,
 * its placeholder audience and its empty banned words and claims keep the setup's brand step
 * "missing" until the person, or their assistant, has written them (brandKitGaps).
 */

export const BRANDS_FOLDER = 'brands';
export const SETTINGS_FILE = 'settings.json';

/** A kit folder's name: lowercase letters, digits and dashes, as a brand slug. */
export const BRAND_SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;

/**
 * Names that cannot be a folder on Windows (CON, NUL, COM1…, whatever the extension), and
 * `example`, the committed kit's slug: a kit of that name would share its brand row.
 */
const RESERVED_SLUGS = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'clock$',
  ...Array.from({ length: 10 }, (_, i) => `com${i}`),
  ...Array.from({ length: 10 }, (_, i) => `lpt${i}`),
  'example',
]);

/** The marker the skeleton leaves wherever something must still be written. */
const TODO = /\bTODO\b/;

/** Colours of the skeleton's templates: neutral, readable, no brand's. */
export const NEUTRAL_COLORS = { background: '#FFFFFF', text: '#1F2937', accent: '#4B5563' };

export const brandsDir = (dataDir: string) => join(resolve(dataDir), BRANDS_FOLDER);

/** The slug, or a refusal saying why it cannot be a kit folder. */
export function checkSlug(slug: string): string {
  if (!BRAND_SLUG.test(slug)) {
    throw new StoreError(
      'invalid',
      'slug must be 1 to 48 lowercase letters, digits and dashes, starting with a letter or digit',
    );
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw new StoreError('invalid', `"${slug}" cannot be used as a brand slug: choose another`);
  }
  return slug;
}

/** A slug from a brand's name ("Café Lumière" → "cafe-lumiere"). */
export function slugFromName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return RESERVED_SLUGS.has(slug) ? `${slug}-brand` : slug;
}

/** The kit folder of a slug, refused unless it is a direct child of the brands folder. */
export function brandKitFolder(dataDir: string, slug: string): string {
  checkSlug(slug);
  const root = brandsDir(dataDir);
  const dir = resolve(root, slug);
  const rel = relative(root, dir);
  if (rel !== slug || rel.includes(sep)) {
    throw new StoreError('invalid', 'the brand kit must be inside the brands folder');
  }
  return dir;
}

// --- settings.json ---------------------------------------------------------------------------

const settingsSchema = z.object({
  activeBrand: z.string().regex(BRAND_SLUG).optional(),
  brands: z
    .record(
      z.string().regex(BRAND_SLUG),
      z.object({ name: z.string().min(1).max(120), timeZone: z.string().min(1).optional() }),
    )
    .default({}),
});
export type DataFolderSettings = z.infer<typeof settingsSchema>;

/** The data folder's settings; empty when the file is missing or cannot be read. */
export function readSettings(dataDir: string): DataFolderSettings {
  try {
    const parsed = settingsSchema.safeParse(
      JSON.parse(readFileSync(join(resolve(dataDir), SETTINGS_FILE), 'utf8')),
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Missing or not JSON: no settings.
  }
  return { brands: {} };
}

async function writeSettings(dataDir: string, settings: DataFolderSettings): Promise<void> {
  const root = resolve(dataDir);
  await mkdir(root, { recursive: true });
  const file = join(root, SETTINGS_FILE);
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

// --- The kits of the data folder -------------------------------------------------------------

export interface DataFolderBrand {
  slug: string;
  name: string;
  dir: string;
  timeZone: string | null;
}

const isKitFolder = (dir: string) => {
  try {
    return statSync(dir).isDirectory() && existsSync(join(dir, 'voice.md'));
  } catch {
    return false;
  }
};

/** The kits in the data folder's brands folder, by slug. */
export async function listDataFolderBrands(dataDir: string): Promise<DataFolderBrand[]> {
  const root = brandsDir(dataDir);
  const settings = readSettings(dataDir);
  const names = await readdir(root).catch(() => [] as string[]);
  return names
    .filter((name) => BRAND_SLUG.test(name) && !RESERVED_SLUGS.has(name))
    .filter((name) => isKitFolder(join(root, name)))
    .sort()
    .map((slug) => ({
      slug,
      name: settings.brands[slug]?.name ?? slug,
      dir: join(root, slug),
      timeZone: settings.brands[slug]?.timeZone ?? null,
    }));
}

/** The active brand of the data folder (settings.json), when its kit folder exists. */
export function activeDataFolderBrand(dataDir: string): DataFolderBrand | null {
  const settings = readSettings(dataDir);
  const slug = settings.activeBrand;
  if (!slug || RESERVED_SLUGS.has(slug)) return null;
  const dir = join(brandsDir(dataDir), slug);
  if (!isKitFolder(dir)) return null;
  return {
    slug,
    name: settings.brands[slug]?.name ?? slug,
    dir,
    timeZone: settings.brands[slug]?.timeZone ?? null,
  };
}

/**
 * The settings the active data-folder brand gives the app, for the ones the environment does
 * not set: BRAND_KIT_DIR (an explicit one wins), BRAND_NAME and PLAN_TIMEZONE.
 */
export function dataFolderBrandEnv(
  env: Record<string, string | undefined>,
  dataDir: string,
): Record<string, string> {
  if (env.BRAND_KIT_DIR?.trim()) return {};
  const active = activeDataFolderBrand(dataDir);
  if (!active) return {};
  return {
    BRAND_KIT_DIR: active.dir,
    ...(env.BRAND_NAME?.trim() ? {} : { BRAND_NAME: active.name }),
    ...(env.PLAN_TIMEZONE?.trim() || !active.timeZone ? {} : { PLAN_TIMEZONE: active.timeZone }),
  };
}

/** True when `dir` is (or links to) a kit inside the data folder's brands folder. */
export function isDataFolderKit(dir: string, dataDir: string | undefined): boolean {
  if (!dataDir) return false;
  const root = realOr(brandsDir(dataDir));
  const rel = relative(root, realOr(dir));
  return rel !== '' && !rel.startsWith('..') && !rel.includes(sep) && BRAND_SLUG.test(rel);
}

/** The real path (links followed), or the resolved one when it does not exist. */
export function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// --- Creating a kit --------------------------------------------------------------------------

export const createBrandKitInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}]+$/u, 'one line, no control characters')
    .describe("The brand's name, as people know it."),
  slug: z
    .string()
    .trim()
    .optional()
    .describe('The kit folder name (lowercase letters, digits, dashes); from the name by default.'),
  language: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'a language tag like en-US, es-AR or fr')
    .describe('The language the posts are written in (en-US, es-AR, fr…).'),
  timeZone: z
    .string()
    .trim()
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, 'an IANA time zone like America/Argentina/Buenos_Aires')
    .describe("The brand's time zone (IANA, e.g. Europe/Madrid): the calendar and schedules."),
});
export type CreateBrandKitInput = z.input<typeof createBrandKitInputSchema>;

/** One line of YAML for a string the person typed (quoted, so nothing in it is YAML). */
const yamlString = (value: string) => JSON.stringify(value);

function skeletonVoice(name: string, language: string): string {
  return `# ${name}: voice

TODO: one or two sentences on what ${name} does, for whom, and where.

## Tone

- TODO: how the posts sound (for example: calm, practical, a little warm).
- TODO: what the posts never sound like.

## Language

- Posts are written in ${language}.
- TODO: how you address the reader, spelling, regional words, emoji or none.

## Do

- TODO: what a good post of ${name} does (lead with the reader's problem, one idea per post…).

## Don't

- TODO: what ${name} never says or promises.

## Examples

Good:

> TODO: a short post you would publish as it is.

Bad:

> TODO: a post you would never publish, and why.
`;
}

function skeletonRules(name: string): string {
  return `# Machine-checked rules for ${yamlString(name).slice(1, -1)}.
# Schema: packages/core/src/brandKit/schemas.ts (brandRulesSchema).

# TODO: whole words or phrases your posts must never use (case-insensitive), e.g.
#   banned_words:
#     - cheapest
banned_words: []

# TODO: claims your posts must never make, as regular expressions (JavaScript), e.g.
#   banned_claims:
#     - id: absolute-guarantee
#       pattern: '\\b(100%|fully|always)\\s+guaranteed\\b'
#       message: No absolute guarantees.
banned_claims: []

# Text that must appear in the post when the condition applies. Write it in your language.
required_disclosures:
  - when: ai_image
    text: Image generated with AI
  - when: sponsored
    text: '#ad'

# phone: allow | forbid. email and url: allow | forbid | allowlist (with allowed_domains).
contact_data:
  phone: forbid
  email: forbid
  url: forbid

# Topics the planner never proposes; keywords let the check catch them in drafts.
off_limits_topics: []

# Names never to mention (competitors, for example).
never_mention: []
`;
}

function skeletonAudiences(language: string): string {
  return `# Who the posts are for. Schema: packages/core/src/brandKit/schemas.ts (audienceSchema).
# Platforms: instagram, facebook, linkedin, x, tiktok, youtube.
audiences:
  - id: main
    description: 'TODO: who reads these posts (who they are, what they need from you).'
    platforms: [instagram, facebook]
    language: ${yamlString(language)}
`;
}

/** The example kit's templates (their layouts), with neutral colours. */
async function skeletonTemplates(exampleDir: string): Promise<Record<string, string>> {
  const dir = join(exampleDir, 'templates');
  const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort();
  const out: Record<string, string> = {};
  for (const name of names) {
    const template = JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>;
    out[name] = `${JSON.stringify({ ...template, colors: { ...NEUTRAL_COLORS } }, null, 2)}\n`;
  }
  if (names.length === 0) throw new Error(`no templates in ${dir}`);
  return out;
}

export interface CreatedBrandKit extends DataFolderBrand {
  language: string;
  /** Made the active brand of the data folder. */
  active: true;
}

/**
 * Creates a kit from the blank skeleton in `<DATA_DIR>/brands/<slug>/`, checks that it loads,
 * and makes it the data folder's active brand. Refused when the slug is not safe or a kit of
 * that slug exists. Nothing is written outside the data folder.
 */
export async function createBrandKit(
  dataDir: string,
  input: CreateBrandKitInput,
  exampleDir: string,
): Promise<CreatedBrandKit> {
  const parsed = createBrandKitInputSchema.parse(input);
  const slug = checkSlug(parsed.slug || slugFromName(parsed.name));
  const dir = brandKitFolder(dataDir, slug);
  if (existsSync(dir)) {
    throw new StoreError(
      'conflict',
      `a brand kit "${slug}" already exists in ${brandsDir(dataDir)}: pick another slug, or switch to it`,
    );
  }
  const root = brandsDir(dataDir);
  await mkdir(root, { recursive: true });
  const staging = join(root, `.new-${slug}-${randomBytes(4).toString('hex')}`);
  try {
    await mkdir(join(staging, 'templates'), { recursive: true });
    await writeFile(join(staging, 'voice.md'), skeletonVoice(parsed.name, parsed.language));
    await writeFile(join(staging, 'rules.yaml'), skeletonRules(parsed.name));
    await writeFile(join(staging, 'audiences.yaml'), skeletonAudiences(parsed.language));
    for (const [name, text] of Object.entries(await skeletonTemplates(exampleDir))) {
      await writeFile(join(staging, 'templates', name), text);
    }
    // The skeleton must load as it is: the app runs on it at once.
    await loadBrandKit(staging);
    await rename(staging, dir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  const settings = readSettings(dataDir);
  await writeSettings(dataDir, {
    ...settings,
    activeBrand: slug,
    brands: { ...settings.brands, [slug]: { name: parsed.name, timeZone: parsed.timeZone } },
  });
  return {
    slug,
    name: parsed.name,
    dir,
    timeZone: parsed.timeZone,
    language: parsed.language,
    active: true,
  };
}

/** Makes an existing kit of the data folder the active brand. */
export async function setActiveDataFolderBrand(
  dataDir: string,
  slug: string,
): Promise<DataFolderBrand> {
  const dir = brandKitFolder(dataDir, slug);
  if (!isKitFolder(dir))
    throw new StoreError('not_found', `no brand kit "${slug}" in ${brandsDir(dataDir)}`);
  const settings = readSettings(dataDir);
  await writeSettings(dataDir, { ...settings, activeBrand: slug });
  return {
    slug,
    name: settings.brands[slug]?.name ?? slug,
    dir,
    timeZone: settings.brands[slug]?.timeZone ?? null,
  };
}

// --- Is it filled in? ------------------------------------------------------------------------

/**
 * What is still missing from a kit, in words the assistant can ask the person about: voice.md
 * with TODO markers left, no audience described, no banned word or claim. Empty when the kit is
 * filled in.
 */
export function brandKitGaps(kit: Pick<BrandKit, 'voice' | 'audiences' | 'rules'>): string[] {
  const gaps: string[] = [];
  const todoLines = kit.voice.split('\n').filter((line) => TODO.test(line));
  if (todoLines.length > 0) {
    let section = 'the introduction';
    const sections: string[] = [];
    for (const line of kit.voice.split('\n')) {
      const heading = /^#{2,6}\s+(.+)$/.exec(line);
      if (heading?.[1]) section = heading[1].trim();
      if (TODO.test(line) && !sections.includes(section)) sections.push(section);
    }
    gaps.push(
      `voice.md still has ${todoLines.length} TODO marker${todoLines.length === 1 ? '' : 's'} (${sections.join(', ')}): describe the business, its tone, language, do's and don'ts, and one good and one bad example post`,
    );
  }
  const described = kit.audiences.filter((a) => !TODO.test(a.description) && !TODO.test(a.id));
  if (described.length === 0) {
    gaps.push(
      'audiences.yaml has no audience described yet: replace the TODO audience with who the posts are for, on which platforms',
    );
  }
  const words = kit.rules.banned_words.filter((w) => !TODO.test(w));
  const claims = kit.rules.banned_claims.filter(
    (c) => !TODO.test(c.pattern) && !TODO.test(c.message),
  );
  if (words.length === 0 && claims.length === 0) {
    gaps.push(
      'rules.yaml has no banned words or banned claims yet: add the words and promises the brand must never use (prices, guarantees, competitors’ names…)',
    );
  }
  return gaps;
}
