import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import type { BrandKit, Template } from './schemas.js';
import { audiencesFileSchema, brandRulesSchema, templateSchema } from './schemas.js';

export interface BrandKitIssue {
  /** File inside the brand folder, e.g. `rules.yaml` or `templates/story.json`. */
  file: string;
  /** Path inside the file, e.g. `banned_claims.0.pattern`; empty for the whole file. */
  path: string;
  message: string;
}

export class BrandKitError extends Error {
  constructor(
    readonly dir: string,
    readonly issues: BrandKitIssue[],
  ) {
    super(
      `Invalid brand kit at ${dir}:\n` +
        issues.map((i) => `  ${i.file}${i.path ? ` (${i.path})` : ''}: ${i.message}`).join('\n'),
    );
    this.name = 'BrandKitError';
  }
}

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

function parseWith<T extends z.ZodType>(
  schema: T,
  raw: unknown,
  file: string,
  issues: BrandKitIssue[],
): z.infer<T> | undefined {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    issues.push({ file, path: issue.path.join('.'), message: issue.message });
  }
  return undefined;
}

function parseStructured(
  text: string,
  file: string,
  format: 'yaml' | 'json',
  issues: BrandKitIssue[],
): unknown {
  try {
    return format === 'yaml' ? parseYaml(text) : JSON.parse(text);
  } catch (error) {
    issues.push({
      file,
      path: '',
      message: `not valid ${format.toUpperCase()}: ${(error as Error).message}`,
    });
    return undefined;
  }
}

/**
 * Reads and validates a brand folder: voice.md, rules.yaml, audiences.yaml and
 * templates/*.json. Collects every problem before failing, so one run shows them all.
 */
export async function loadBrandKit(dir: string): Promise<BrandKit> {
  const root = resolve(dir);
  const issues: BrandKitIssue[] = [];

  const voice = await readText(join(root, 'voice.md'));
  if (voice === undefined) issues.push({ file: 'voice.md', path: '', message: 'file is missing' });
  else if (voice.trim() === '')
    issues.push({ file: 'voice.md', path: '', message: 'file is empty' });

  const rulesText = await readText(join(root, 'rules.yaml'));
  const rules =
    rulesText === undefined
      ? (issues.push({ file: 'rules.yaml', path: '', message: 'file is missing' }), undefined)
      : parseWith(
          brandRulesSchema,
          parseStructured(rulesText, 'rules.yaml', 'yaml', issues) ?? {},
          'rules.yaml',
          issues,
        );

  const audiencesText = await readText(join(root, 'audiences.yaml'));
  const audiencesFile =
    audiencesText === undefined
      ? (issues.push({ file: 'audiences.yaml', path: '', message: 'file is missing' }), undefined)
      : parseWith(
          audiencesFileSchema,
          parseStructured(audiencesText, 'audiences.yaml', 'yaml', issues),
          'audiences.yaml',
          issues,
        );

  const templates: Template[] = [];
  let templateFiles: string[] = [];
  try {
    templateFiles = (await readdir(join(root, 'templates')))
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (templateFiles.length === 0) {
    issues.push({ file: 'templates/', path: '', message: 'needs at least one template (*.json)' });
  }
  for (const name of templateFiles) {
    const file = `templates/${name}`;
    const text = await readFile(join(root, 'templates', name), 'utf8');
    const template = parseWith(
      templateSchema,
      parseStructured(text, file, 'json', issues),
      file,
      issues,
    );
    if (!template) continue;
    if (`${template.id}.json` !== name) {
      issues.push({ file, path: 'id', message: `id "${template.id}" must match the file name` });
    }
    templates.push(template);
  }

  if (issues.length > 0 || voice === undefined || !rules || !audiencesFile) {
    throw new BrandKitError(root, issues);
  }

  return { id: basename(root), voice, rules, audiences: audiencesFile.audiences, templates };
}
