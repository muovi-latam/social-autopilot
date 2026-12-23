// Node-only helpers that read from disk.
import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { type ModelsConfig, parseModelsConfig } from './config.js';
import { ModelConfigError } from './errors.js';

/** Reads and validates a models config file (YAML, or JSON, which is valid YAML). */
export async function loadModelsConfig(path: string): Promise<ModelsConfig> {
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, 'utf8'));
  } catch (error) {
    throw new ModelConfigError(
      `Cannot read models config ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseModelsConfig(raw);
}
