import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { SourcePlugin } from '@social-autopilot/sources';
import { builtInSources } from '@social-autopilot/sources';
import type { Config } from '../config.js';
import { resolveWithExample } from '../config.js';

/**
 * sources.yaml: which source plugins each brand runs and when (see sources.example.yaml).
 * Secrets never go in the file: each source names the environment variables that hold them
 * (`secretsEnv: { token: GITHUB_TOKEN }`). A bad entry fails only that source, never the server.
 */

const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'must be an environment variable name, e.g. GITHUB_TOKEN');

const sourceEntrySchema = z.strictObject({
  /** Unique per brand; defaults to the plugin id. */
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes')
    .optional(),
  plugin: z.string().min(1),
  config: z.unknown().default({}),
  /** Plugin secret name → environment variable that holds it. */
  secretsEnv: z.record(z.string().min(1), envName).default({}),
  enabled: z.boolean().default(true),
});

export const DEFAULT_COLLECT_CRON = '0 6 * * *';

export const sourcesFileSchema = z.strictObject({
  schedule: z
    .strictObject({
      /** When sources are collected, in PLAN_TIMEZONE. Daily at 06:00 by default. */
      cron: z.string().trim().min(1).default(DEFAULT_COLLECT_CRON),
      /** How far back each run reads. Signals are stored once, so overlapping runs are safe. */
      lookbackDays: z.number().int().min(1).max(90).default(8),
    })
    .default({ cron: DEFAULT_COLLECT_CRON, lookbackDays: 8 }),
  /** Brand slug (the brand kit folder name) → its sources. */
  brands: z.record(z.string().min(1), z.array(sourceEntrySchema)).default({}),
});

export interface ConfiguredSource {
  id: string;
  pluginId: string;
  /** Undefined when the plugin is unknown. */
  plugin: SourcePlugin<unknown> | undefined;
  config: unknown;
  secretsEnv: Record<string, string>;
  /** Why this source cannot run; it is then recorded as failed at each run. */
  problem?: string;
}

export interface SourcesSetup {
  cron: string;
  lookbackDays: number;
  /** Per brand slug. */
  brands: Record<string, ConfiguredSource[]>;
  /** Problems with the file itself. */
  problems: string[];
  path: string | null;
}

/** Keys that look like a secret written into the file instead of the environment. */
const SECRET_KEY = /^(api[_-]?key|apikey|key|secret|token|password|authorization)$/i;

function secretKeys(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => secretKeys(v, [...path, String(i)]));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(SECRET_KEY.test(key) ? [[...path, key].join('.')] : []),
    ...secretKeys(v, [...path, key]),
  ]);
}

const PLUGINS = builtInSources as unknown as Record<string, SourcePlugin<unknown>>;

/** Validates a parsed sources file. Entry problems are attached to the entry, not thrown. */
export function parseSourcesFile(
  raw: unknown,
  plugins: Record<string, SourcePlugin<unknown>> = PLUGINS,
): Omit<SourcesSetup, 'path'> {
  const result = sourcesFileSchema.safeParse(raw ?? {});
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    return { cron: DEFAULT_COLLECT_CRON, lookbackDays: 8, brands: {}, problems };
  }
  const brands: Record<string, ConfiguredSource[]> = {};
  for (const [slug, entries] of Object.entries(result.data.brands)) {
    const seen = new Set<string>();
    brands[slug] = entries
      .filter((entry) => entry.enabled)
      .map((entry, index) => {
        const id = entry.id ?? entry.plugin;
        const source: ConfiguredSource = {
          id,
          pluginId: entry.plugin,
          plugin: plugins[entry.plugin],
          config: entry.config,
          secretsEnv: entry.secretsEnv,
        };
        const where = `brands.${slug}.${index}`;
        const leaked = secretKeys(entry.config);
        if (entry.plugin === 'manual') {
          source.problem = `${where}: team notes are collected automatically; remove the manual entry`;
        } else if (!source.plugin) {
          source.problem = `${where}: unknown plugin "${entry.plugin}" (known: ${Object.keys(plugins).join(', ')})`;
        } else if (seen.has(id)) {
          source.problem = `${where}: duplicate source id "${id}"; give each source its own id`;
        } else if (leaked.length > 0) {
          source.problem = `${where}: secrets do not belong in the file (found ${leaked.join(', ')}); name an environment variable in secretsEnv`;
        } else {
          const parsed = source.plugin.configSchema.safeParse(entry.config);
          if (!parsed.success) {
            source.problem = `${where}: invalid config: ${parsed.error.issues
              .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
              .join('; ')}`;
          }
        }
        seen.add(id);
        return source;
      });
  }
  return {
    cron: result.data.schedule.cron,
    lookbackDays: result.data.schedule.lookbackDays,
    brands,
    problems: [],
  };
}

/**
 * Reads SOURCES_CONFIG (sources.example.yaml in development when it is missing). No file means
 * no configured sources: team notes are still collected.
 */
export async function loadSourcesSetup(
  config: Pick<Config, 'SOURCES_CONFIG' | 'NODE_ENV'>,
  warn: (message: string) => void,
): Promise<SourcesSetup> {
  const file = resolveWithExample(
    config,
    config.SOURCES_CONFIG,
    'sources.example.yaml',
    'SOURCES_CONFIG',
  );
  if (!file) {
    warn(`SOURCES_CONFIG: ${config.SOURCES_CONFIG} not found; only team notes will be collected`);
    return { cron: DEFAULT_COLLECT_CRON, lookbackDays: 8, brands: {}, problems: [], path: null };
  }
  if (file.warning) warn(file.warning);
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(file.path, 'utf8'));
  } catch (error) {
    const message = `cannot read ${file.path}: ${error instanceof Error ? error.message : String(error)}`;
    warn(message);
    return {
      cron: DEFAULT_COLLECT_CRON,
      lookbackDays: 8,
      brands: {},
      problems: [message],
      path: file.path,
    };
  }
  const setup = { ...parseSourcesFile(raw), path: file.path };
  for (const problem of setup.problems) warn(`sources config: ${problem}`);
  for (const sources of Object.values(setup.brands)) {
    for (const source of sources) if (source.problem) warn(`sources config: ${source.problem}`);
  }
  return setup;
}
