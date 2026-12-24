import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { envSchema, resolveConfigPath } from '../config.js';
import type { SecretStore, UnavailableStore } from './store.js';
import { SECRET_NAME, isUnavailable } from './store.js';

/**
 * The secrets the app reads from its settings: those of the server itself, and every key the
 * models and sources configs name (`apiKeyEnv`, `secretsEnv`). For each one the environment
 * wins; a name it does not set (or sets empty) is read from the keychain.
 */
export const SERVER_SECRETS = [
  'TOKEN_ENCRYPTION_KEY',
  'TOKEN_ENCRYPTION_OLD_KEYS',
  'MEDIA_URL_SECRET',
  // Not a secret, but the Connections page saves it next to its secret (issue #46).
  'META_APP_ID',
  'META_APP_SECRET',
  // The own YouTube, LinkedIn and X apps (issue #46, part C): the ids are not secrets either.
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'LINKEDIN_CLIENT_ID',
  'LINKEDIN_CLIENT_SECRET',
  'X_CLIENT_ID',
  'X_CLIENT_SECRET',
  'MANUAL_REMINDER_WEBHOOK_SECRET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_SESSION_TOKEN',
] as const;

/** Generated into the keychain at the local app's first start when nothing provides them. */
export const GENERATED_SECRETS: Record<string, () => string> = {
  // 32 random bytes, base64: the AES-256-GCM key of platform tokens.
  TOKEN_ENCRYPTION_KEY: () => randomBytes(32).toString('base64'),
  // The HMAC key of signed media URLs: 48 random bytes, 64 characters.
  MEDIA_URL_SECRET: () => randomBytes(48).toString('base64url'),
};

const readText = (path: string) => {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
};

/** Every `apiKeyEnv: NAME` of a models file, commented examples included. */
function modelKeyNames(text: string): string[] {
  return [...text.matchAll(/\bapiKeyEnv:\s*["']?([A-Z][A-Z0-9_]*)/g)].map((m) => m[1] ?? '');
}

/** Every variable a sources file names in `secretsEnv`. */
function sourceSecretNames(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return [];
  }
  const names: string[] = [];
  const brands = (parsed as { brands?: Record<string, unknown> } | null)?.brands;
  for (const list of Object.values(brands ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const source of list as Array<{ secretsEnv?: unknown }>) {
      const secrets = source?.secretsEnv;
      if (secrets && typeof secrets === 'object') {
        for (const value of Object.values(secrets))
          if (typeof value === 'string') names.push(value);
      }
    }
  }
  return names;
}

/**
 * The names the app may read, sorted: the server's own, then those named in the models and
 * sources configs (MODELS_CONFIG, SOURCES_CONFIG) and in their committed examples.
 */
export function knownSecretNames(env: Record<string, string | undefined>): string[] {
  const models = env.MODELS_CONFIG?.trim() || 'models.yaml';
  const sources = env.SOURCES_CONFIG?.trim() || 'sources.yaml';
  const names = new Set<string>(SERVER_SECRETS);
  for (const file of [models, 'models.example.yaml']) {
    for (const name of modelKeyNames(readText(resolveConfigPath(file)))) names.add(name);
  }
  for (const file of [sources, 'sources.example.yaml']) {
    for (const name of sourceSecretNames(readText(resolveConfigPath(file)))) names.add(name);
  }
  return [...names].filter((n) => SECRET_NAME.test(n)).sort();
}

/** True when the environment provides the name (an empty value, as Compose passes, does not). */
export const inEnvironment = (env: Record<string, string | undefined>, name: string) =>
  (env[name] ?? '').trim() !== '';

/**
 * Checks a value against the setting's own rules (TOKEN_ENCRYPTION_KEY must be 32 bytes of
 * base64, MEDIA_URL_SECRET at least 32 characters…); null when it passes or the name has no
 * rules. The message never contains the value.
 */
export function secretProblem(name: string, value: string): string | null {
  const field = (envSchema.shape as Record<string, { safeParse(v: unknown): unknown }>)[name];
  if (!field) return null;
  const result = field.safeParse(value) as {
    success: boolean;
    error?: { issues: Array<{ message: string }> };
  };
  return result.success ? null : (result.error?.issues[0]?.message ?? 'not a valid value');
}

export interface LoadedSecrets {
  /** The environment with the keychain's values added where it had none. */
  env: Record<string, string | undefined>;
  /** Names whose value came from the keychain (never the values). */
  fromKeychain: string[];
  /** Names generated into the keychain on this start. */
  generated: string[];
  /** What to tell the person: no keychain, a name that could not be read. */
  notes: string[];
}

export interface LoadSecretsOptions {
  /** Generate TOKEN_ENCRYPTION_KEY and MEDIA_URL_SECRET into the keychain when absent. */
  generate?: boolean;
  /** The names to read; `knownSecretNames(env)` by default. */
  names?: string[];
}

/**
 * The app's environment with its secrets: the environment's own value for each name, else the
 * keychain's. Without a keychain (`store` unavailable) the environment is returned as it is,
 * with a note saying so; nothing is generated, since it would be lost at the next start.
 */
export async function loadSecrets(
  env: Record<string, string | undefined>,
  store: SecretStore | UnavailableStore | null,
  options: LoadSecretsOptions = {},
): Promise<LoadedSecrets> {
  const result: LoadedSecrets = { env: { ...env }, fromKeychain: [], generated: [], notes: [] };
  if (store === null) return result;
  if (isUnavailable(store)) {
    result.notes.push(
      `${store.unavailable}. Keys are read from the environment (and .env) only` +
        (options.generate
          ? '; TOKEN_ENCRYPTION_KEY and MEDIA_URL_SECRET are not generated, so posting through ' +
            'platform APIs stays off until they are set.'
          : '.'),
    );
    return result;
  }
  const names = options.names ?? knownSecretNames(env);
  for (const name of names) {
    if (inEnvironment(env, name)) continue;
    let value: string | null;
    try {
      value = await store.get(name);
    } catch (error) {
      // Not a definite "absent": never generate over a value that could not be read.
      result.notes.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    if (value !== null && value !== '') {
      result.env[name] = value;
      result.fromKeychain.push(name);
      continue;
    }
    const generate = options.generate ? GENERATED_SECRETS[name] : undefined;
    if (generate) {
      const fresh = generate();
      try {
        await store.set(name, fresh);
      } catch (error) {
        result.notes.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      result.env[name] = fresh;
      result.generated.push(name);
    }
  }
  return result;
}
