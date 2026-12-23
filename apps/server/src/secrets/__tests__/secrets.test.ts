import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { KeysIo } from '../keysCommand.js';
import { runKeysCommand } from '../keysCommand.js';
import { SERVER_SECRETS, knownSecretNames, loadSecrets, secretProblem } from '../load.js';
import type { SecretStore } from '../store.js';
import { isUnavailable, memorySecretStore, openKeychain, secretStoreFor } from '../store.js';

/**
 * The keys of the local app. Every test here runs on an in-memory store: none touches the
 * keychain of the machine, except the last one, which runs only with KEYCHAIN_TEST=1.
 */
const KEY = Buffer.alloc(32, 7).toString('base64');

describe('loadSecrets', () => {
  it('keeps the environment’s value over the keychain’s, and fills what it does not set', async () => {
    const store = memorySecretStore({ ANTHROPIC_API_KEY: 'from-keychain', GITHUB_TOKEN: 'gh-k' });
    const loaded = await loadSecrets({ ANTHROPIC_API_KEY: 'from-env', GITHUB_TOKEN: '' }, store, {
      names: ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GEMINI_API_KEY'],
    });
    expect(loaded.env).toMatchObject({ ANTHROPIC_API_KEY: 'from-env', GITHUB_TOKEN: 'gh-k' });
    expect(loaded.env.GEMINI_API_KEY).toBeUndefined();
    expect(loaded.fromKeychain).toEqual(['GITHUB_TOKEN']);
    expect(loaded.generated).toEqual([]);
  });

  it('generates TOKEN_ENCRYPTION_KEY and MEDIA_URL_SECRET once, then reads them back', async () => {
    const store = memorySecretStore();
    const first = await loadSecrets({}, store, { generate: true });
    expect(first.generated.sort()).toEqual(['MEDIA_URL_SECRET', 'TOKEN_ENCRYPTION_KEY']);
    const key = store.values.get('TOKEN_ENCRYPTION_KEY') ?? '';
    expect(secretProblem('TOKEN_ENCRYPTION_KEY', key)).toBeNull();
    expect(
      secretProblem('MEDIA_URL_SECRET', store.values.get('MEDIA_URL_SECRET') ?? ''),
    ).toBeNull();
    expect(first.env.TOKEN_ENCRYPTION_KEY).toBe(key);

    const second = await loadSecrets({}, store, { generate: true });
    expect(second.generated).toEqual([]);
    expect(second.env.TOKEN_ENCRYPTION_KEY).toBe(key);
    // The environment's key wins and nothing is generated for it.
    const third = await loadSecrets({ TOKEN_ENCRYPTION_KEY: KEY }, memorySecretStore(), {
      generate: true,
    });
    expect(third.env.TOKEN_ENCRYPTION_KEY).toBe(KEY);
    expect(third.generated).toEqual(['MEDIA_URL_SECRET']);
  });

  it('never generates over a value the keychain could not read', async () => {
    const failing: SecretStore = {
      description: 'a locked keychain',
      get: () => Promise.reject(new Error('a locked keychain: could not read')),
      set: () => Promise.reject(new Error('must not be called')),
      delete: () => Promise.resolve(false),
    };
    const loaded = await loadSecrets({}, failing, {
      generate: true,
      names: ['TOKEN_ENCRYPTION_KEY'],
    });
    expect(loaded.generated).toEqual([]);
    expect(loaded.env.TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(loaded.notes).toEqual(['a locked keychain: could not read']);
  });

  it('says clearly when there is no keychain, and keeps the environment as it is', async () => {
    const env = { ANTHROPIC_API_KEY: 'from-env' };
    const loaded = await loadSecrets(
      env,
      { unavailable: 'Secret Service is not available' },
      {
        generate: true,
      },
    );
    expect(loaded.env).toEqual(env);
    expect(loaded.generated).toEqual([]);
    expect(loaded.notes[0]).toMatch(
      /^Secret Service is not available\. Keys are read from the environment \(and \.env\) only; TOKEN_ENCRYPTION_KEY and MEDIA_URL_SECRET are not generated/,
    );
    expect((await loadSecrets(env, null)).notes).toEqual([]);
  });

  it('knows the server’s secrets and every key the example configs name', () => {
    const names = knownSecretNames({});
    for (const name of SERVER_SECRETS) expect(names).toContain(name);
    for (const name of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'FAL_KEY']) {
      expect(names).toContain(name);
    }
    expect(names).toEqual([...names].sort());
  });

  it('turns the keychain off with USE_KEYCHAIN=false, without loading it', async () => {
    const store = await secretStoreFor({ USE_KEYCHAIN: 'false' });
    expect(isUnavailable(store) && store.unavailable).toMatch(/USE_KEYCHAIN=false/);
  });
});

function io(store: KeysIo['store'], env: KeysIo['env'] = {}, input = '') {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  return {
    out,
    err,
    prompts,
    io: {
      env,
      store,
      readSecret: (prompt: string) => {
        prompts.push(prompt);
        return Promise.resolve(input);
      },
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
    } satisfies KeysIo,
  };
}

describe('social-autopilot keys', () => {
  it('saves a value read from the prompt or stdin, and never prints it', async () => {
    const store = memorySecretStore();
    const run = io(store, {}, 'sk-test-value\n');
    expect(await runKeysCommand(['set', 'ANTHROPIC_API_KEY'], run.io)).toBe(0);
    expect(store.values.get('ANTHROPIC_API_KEY')).toBe('sk-test-value');
    expect(run.prompts).toEqual(['ANTHROPIC_API_KEY: ']);
    expect([...run.out, ...run.err].join('\n')).not.toContain('sk-test-value');
  });

  it('refuses a value on the command line, a bad name, an empty value and an invalid key', async () => {
    const store = memorySecretStore();
    const argv = io(store);
    expect(await runKeysCommand(['set', 'ANTHROPIC_API_KEY', 'sk-on-argv'], argv.io)).toBe(2);
    expect(argv.err.join('\n')).toMatch(/never taken from the command line/);
    expect(argv.err.join('\n')).not.toContain('sk-on-argv');
    expect(await runKeysCommand(['set', 'lower-case'], io(store).io)).toBe(2);
    expect(await runKeysCommand(['set', 'GITHUB_TOKEN'], io(store, {}, '  \n').io)).toBe(1);
    const bad = io(store, {}, 'not-32-bytes');
    expect(await runKeysCommand(['set', 'TOKEN_ENCRYPTION_KEY'], bad.io)).toBe(1);
    expect(bad.err.join('\n')).toMatch(/TOKEN_ENCRYPTION_KEY: must be 32 random bytes/);
    expect(bad.err.join('\n')).not.toContain('not-32-bytes');
    expect(store.values.size).toBe(0);
  });

  it('lists names with "set" or "not set", never values, and deletes', async () => {
    const store = memorySecretStore({ GITHUB_TOKEN: 'ghp-secret', TOKEN_ENCRYPTION_KEY: KEY });
    const list = io(store, { ANTHROPIC_API_KEY: 'env-secret' });
    expect(await runKeysCommand(['list'], list.io)).toBe(0);
    const text = list.out.join('\n');
    expect(text).toMatch(/^Keys in in-memory store:/);
    expect(text).toMatch(/GITHUB_TOKEN\s+set\n/);
    expect(text).toMatch(/GEMINI_API_KEY\s+not set/);
    expect(text).toMatch(/ANTHROPIC_API_KEY\s+not set \(the environment sets it, and wins\)/);
    for (const value of ['ghp-secret', KEY, 'env-secret']) expect(text).not.toContain(value);

    const del = io(store);
    expect(await runKeysCommand(['delete', 'GITHUB_TOKEN'], del.io)).toBe(0);
    expect(store.values.has('GITHUB_TOKEN')).toBe(false);
    expect(del.out).toEqual(['GITHUB_TOKEN deleted from in-memory store.']);
    const again = io(store);
    await runKeysCommand(['delete', 'GITHUB_TOKEN'], again.io);
    expect(again.out).toEqual(['GITHUB_TOKEN was not set.']);
  });

  it('says what to do when there is no keychain', async () => {
    const run = io({ unavailable: 'Secret Service is not available: no D-Bus session' });
    expect(await runKeysCommand(['list'], run.io)).toBe(1);
    expect(run.err.join('\n')).toMatch(
      /Secret Service is not available: no D-Bus session\.\nSet the keys as environment variables/,
    );
  });
});

/**
 * The real keychain, opt-in: KEYCHAIN_TEST=1. Saves, reads and deletes one throwaway entry
 * under a service of its own. Where there is no keychain (headless Linux) it checks that the
 * reason is given.
 */
describe.runIf(process.env.KEYCHAIN_TEST === '1')('the system keychain (KEYCHAIN_TEST=1)', () => {
  it('saves, reads and deletes a throwaway entry', async () => {
    const service = `social-autopilot-test-${randomUUID()}`;
    const store = await openKeychain(service);
    if (isUnavailable(store)) {
      expect(process.platform).toBe('linux');
      expect(store.unavailable).toMatch(/Secret Service is not available/);
      return;
    }
    const value = randomUUID();
    try {
      expect(await store.get('THROWAWAY_KEY')).toBeNull();
      await store.set('THROWAWAY_KEY', value);
      expect(await store.get('THROWAWAY_KEY')).toBe(value);
    } finally {
      expect(await store.delete('THROWAWAY_KEY')).toBe(true);
    }
    expect(await store.get('THROWAWAY_KEY')).toBeNull();
    expect(await store.delete('THROWAWAY_KEY')).toBe(false);
  });
});
