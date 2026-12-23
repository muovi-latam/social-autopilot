import type { SecretStore, UnavailableStore } from './store.js';
import { SECRET_NAME, isUnavailable } from './store.js';
import { inEnvironment, knownSecretNames, secretProblem } from './load.js';

/**
 * `social-autopilot keys set|list|delete`: the keys in the system keychain. A value is read
 * from a hidden prompt or from stdin, never from the command line (it would stay in the shell
 * history and be visible to other processes), and is never printed.
 */
export const KEYS_USAGE = `Usage: social-autopilot keys <command>

Commands:
  set NAME      Save a key in the system keychain. The value is asked for without showing it,
                or read from stdin: printf %s "$VALUE" | social-autopilot keys set NAME
  list          The keys the app reads, and whether each is set. Values are never shown.
  delete NAME   Remove a key from the keychain.

An environment variable (or .env) of the same name wins over the keychain.`;

export interface KeysIo {
  env: Record<string, string | undefined>;
  /** The keychain, or why there is none. */
  store: SecretStore | UnavailableStore;
  /** Reads the value: a hidden prompt on a terminal, else all of stdin. */
  readSecret(prompt: string): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

/** Runs the command; returns the exit code. */
export async function runKeysCommand(args: string[], io: KeysIo): Promise<number> {
  const [command, name, ...rest] = args;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    io.out(KEYS_USAGE);
    return command ? 0 : 2;
  }
  if (command !== 'set' && command !== 'list' && command !== 'delete') {
    io.err(`unknown keys command: ${command}\n\n${KEYS_USAGE}`);
    return 2;
  }
  if (command !== 'list' && (!name || !SECRET_NAME.test(name))) {
    io.err(
      `keys ${command} needs a NAME in capitals, as the configs name it (e.g. ANTHROPIC_API_KEY)`,
    );
    return 2;
  }
  if (rest.length > 0 || (command === 'list' && name)) {
    io.err(
      command === 'set'
        ? 'keys set takes only the NAME: the value is asked for, or read from stdin, never ' +
            'taken from the command line'
        : `too many arguments for keys ${command}`,
    );
    return 2;
  }
  const { store } = io;
  if (isUnavailable(store)) {
    io.err(`${store.unavailable}.\nSet the keys as environment variables (or in .env) instead.`);
    return 1;
  }

  if (command === 'list') {
    io.out(`Keys in ${store.description}:`);
    const names = knownSecretNames(io.env);
    const width = Math.max(...names.map((n) => n.length));
    for (const key of names) {
      let state: string;
      try {
        state = (await store.get(key)) ? 'set' : 'not set';
      } catch (error) {
        state = `unreadable (${error instanceof Error ? error.message : String(error)})`;
      }
      const env = inEnvironment(io.env, key) ? ' (the environment sets it, and wins)' : '';
      io.out(`  ${key.padEnd(width)}  ${state}${env}`);
    }
    return 0;
  }

  const key = name as string;
  if (command === 'delete') {
    const deleted = await store.delete(key);
    io.out(deleted ? `${key} deleted from ${store.description}.` : `${key} was not set.`);
    return 0;
  }

  const value = (await io.readSecret(`${key}: `)).replace(/\r?\n$/, '');
  if (value.trim() === '') {
    io.err('no value given: nothing saved');
    return 1;
  }
  const problem = secretProblem(key, value);
  if (problem) {
    io.err(`${key}: ${problem}. Nothing saved.`);
    return 1;
  }
  await store.set(key, value);
  io.out(`${key} saved in ${store.description}.`);
  if (inEnvironment(io.env, key)) {
    io.out(`Note: the environment also sets ${key}, and its value wins while it is set.`);
  }
  if (!knownSecretNames(io.env).includes(key)) {
    io.out(
      `Note: no config names ${key} yet; the app reads it once models.yaml or sources.yaml does.`,
    );
  }
  return 0;
}

/**
 * The value from stdin: on a terminal a prompt that echoes nothing (Ctrl+C cancels), else
 * everything piped in.
 */
export function readSecretFromStdin(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve, reject) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk: string) => (data += chunk));
      stdin.once('end', () => resolve(data));
      stdin.once('error', reject);
    });
  }
  return new Promise((resolve, reject) => {
    process.stderr.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const done = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done();
        if (char === '\u0003') return done(new Error('cancelled'));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    stdin.on('data', onData);
  });
}
