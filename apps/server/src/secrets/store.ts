/**
 * Where the local app keeps API keys and its own secrets: the system keychain (macOS Keychain,
 * Windows Credential Manager, the Secret Service on Linux), one entry per name under one service
 * (`social-autopilot` by default, KEYCHAIN_SERVICE). The environment always wins over it (see
 * load.ts), so Docker and CI keep working on environment variables alone.
 *
 * Values are only ever returned to the caller that loads them into the app's settings: no
 * function here logs a value or puts one in an error message.
 */
export interface SecretStore {
  /** What the store is, for messages: e.g. `macOS Keychain (service social-autopilot)`. */
  readonly description: string;
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  /** True when there was a value to delete. */
  delete(name: string): Promise<boolean>;
}

/** The keychain could not be used: the reason says why and what still works. */
export interface UnavailableStore {
  unavailable: string;
}

export const DEFAULT_KEYCHAIN_SERVICE = 'social-autopilot';

/** A secret's name: an environment variable name, as the configs reference it. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** A store in memory: for tests, which must never touch the keychain of the machine. */
export function memorySecretStore(initial: Record<string, string> = {}): SecretStore & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    description: 'in-memory store',
    values,
    get: (name) => Promise.resolve(values.get(name) ?? null),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve();
    },
    delete: (name) => Promise.resolve(values.delete(name)),
  };
}

const KEYCHAIN_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'macOS Keychain',
  win32: 'Windows Credential Manager',
  linux: 'Secret Service',
};

/** The keyring module's error, without anything that could carry a value. */
const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300) ?? '';

/** The part of @napi-rs/keyring this file uses. */
interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}
type KeyringModule = {
  Entry: new (
    service: string,
    account: string,
    options?: { linux?: { store?: 'secret-service' | 'keyutils' } },
  ) => KeyringEntry;
};

/**
 * Opens the system keychain, or says why it cannot: the native module has no build for this
 * system, or (headless Linux) no Secret Service answers. On Linux the Secret Service is
 * required: the kernel keyring the module would fall back to forgets everything at a reboot.
 */
export async function openKeychain(
  service: string = DEFAULT_KEYCHAIN_SERVICE,
  platform: NodeJS.Platform = process.platform,
): Promise<SecretStore | UnavailableStore> {
  const name = KEYCHAIN_NAMES[platform] ?? 'system keychain';
  let keyring: KeyringModule;
  try {
    keyring = (await import('@napi-rs/keyring')) as unknown as KeyringModule;
  } catch (error) {
    return { unavailable: `the keychain module does not load here: ${reasonOf(error)}` };
  }
  const options = platform === 'linux' ? { linux: { store: 'secret-service' as const } } : {};
  const entry = (account: string) => new keyring.Entry(service, account, options);
  try {
    // A read of an entry that does not exist: null when the keychain answers.
    entry('__probe__').getPassword();
  } catch (error) {
    return { unavailable: `${name} is not available: ${reasonOf(error)}` };
  }
  const guard = <T>(what: string, run: () => T): Promise<T> => {
    try {
      return Promise.resolve(run());
    } catch (error) {
      return Promise.reject(new Error(`${name}: could not ${what}: ${reasonOf(error)}`));
    }
  };
  return {
    description: `${name} (service ${service})`,
    get: (account) => guard(`read ${account}`, () => entry(account).getPassword()),
    set: (account, value) => guard(`save ${account}`, () => entry(account).setPassword(value)),
    delete: (account) => guard(`delete ${account}`, () => entry(account).deletePassword()),
  };
}

export const isUnavailable = (store: SecretStore | UnavailableStore): store is UnavailableStore =>
  'unavailable' in store;

/** The keychain the settings ask for: off with USE_KEYCHAIN=false, under KEYCHAIN_SERVICE. */
export function secretStoreFor(
  env: Record<string, string | undefined>,
): Promise<SecretStore | UnavailableStore> {
  const use = (env.USE_KEYCHAIN ?? '').trim().toLowerCase();
  if (use === 'false' || use === '0' || use === 'no') {
    return Promise.resolve({ unavailable: 'the keychain is turned off (USE_KEYCHAIN=false)' });
  }
  return openKeychain(env.KEYCHAIN_SERVICE?.trim() || DEFAULT_KEYCHAIN_SERVICE);
}
