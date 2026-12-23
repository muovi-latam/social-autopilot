import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { Document, isMap, isSeq, parseDocument } from 'yaml';
import type { Config } from '../config.js';
import { resolveConfigPath } from '../config.js';
import { parseSourcesFile } from '../sources/config.js';
import { StoreError } from '../store/errors.js';

/**
 * Adding a source to sources.yaml for the company's assistant (issue #45). The file is edited as
 * a YAML document, so its comments stay; the result is validated with the same parser the
 * server reads it with, and a source with a problem (an unknown plugin, a bad config, a secret
 * written into the file) is refused before anything is written. Secrets stay in the
 * environment: an entry names the variables (`secretsEnv`).
 */

export interface NewSourceEntry {
  id: string;
  plugin: string;
  config: Record<string, unknown>;
  secretsEnv?: Record<string, string> | undefined;
  enabled?: boolean | undefined;
}

const NEW_FILE_HEADER =
  'Which sources each brand reads, and when (see sources.example.yaml). Secrets never go in this\nfile: name the environment variable that holds each one under secretsEnv.';

export async function addSourceToFile(
  config: Pick<Config, 'SOURCES_CONFIG'>,
  brandSlug: string,
  entry: NewSourceEntry,
): Promise<{ path: string; created: boolean }> {
  const path = resolveConfigPath(config.SOURCES_CONFIG);
  const created = !existsSync(path);
  let doc: Document;
  if (created) {
    doc = new Document({ brands: {} });
    doc.commentBefore = ` ${NEW_FILE_HEADER.replaceAll('\n', '\n ')}`;
  } else {
    doc = parseDocument(await readFile(path, 'utf8'));
    if (doc.errors.length > 0) {
      throw new StoreError('invalid', `${path} is not valid YAML: ${doc.errors[0]?.message}`);
    }
  }
  if (!isMap(doc.get('brands')) && doc.get('brands') !== undefined) {
    throw new StoreError('invalid', `${path}: brands must be a mapping`);
  }
  if (doc.get('brands') === undefined) doc.set('brands', doc.createNode({}));
  const list = doc.getIn(['brands', brandSlug]);
  if (list !== undefined && !isSeq(list)) {
    throw new StoreError('invalid', `${path}: brands.${brandSlug} must be a list`);
  }
  const existing = (doc.toJS() as { brands?: Record<string, { id?: string; plugin?: string }[]> })
    .brands?.[brandSlug];
  if (existing?.some((e) => (e.id ?? e.plugin) === entry.id)) {
    throw new StoreError('conflict', `a source with id "${entry.id}" already exists`);
  }
  const value = {
    id: entry.id,
    plugin: entry.plugin,
    enabled: entry.enabled ?? true,
    config: entry.config,
    ...(entry.secretsEnv && Object.keys(entry.secretsEnv).length > 0
      ? { secretsEnv: entry.secretsEnv }
      : {}),
  };
  if (list === undefined) doc.setIn(['brands', brandSlug], doc.createNode([value]));
  else doc.addIn(['brands', brandSlug], doc.createNode(value));

  const parsed = parseSourcesFile(doc.toJS());
  if (parsed.problems.length > 0) {
    throw new StoreError('invalid', `sources file: ${parsed.problems.join('; ')}`, {
      issues: parsed.problems,
    });
  }
  // The entry on its own, enabled, so a disabled one is checked too.
  const alone = parseSourcesFile({ brands: { [brandSlug]: [{ ...value, enabled: true }] } });
  const added = alone.brands[brandSlug]?.[0];
  if (alone.problems.length > 0 || !added) {
    throw new StoreError('invalid', `source: ${alone.problems.join('; ')}`, {
      issues: alone.problems,
    });
  }
  if (added.problem) {
    throw new StoreError('invalid', added.problem, { issues: [added.problem] });
  }
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, doc.toString(), 'utf8');
  await rename(temporary, path);
  return { path, created };
}
