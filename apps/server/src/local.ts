import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PgBoss } from 'pg-boss';
import type { Config } from './config.js';
import { REPO_ROOT, loadConfig } from './config.js';
import { localMediaDir, resolveDataDir, writeAppInfo } from './db/dataDir.js';
import { dataFolderBrandEnv } from './brandKits.js';
import { openDatabase } from './db/database.js';
import { migrateToLatest } from './db/migrator.js';
import { createRuntime } from './runtime.js';
import { createApiServer } from './server.js';
import { registerJobs } from './workerJobs.js';
import { loadSecrets } from './secrets/load.js';
import type { SecretStore, UnavailableStore } from './secrets/store.js';

/**
 * The local app (`social-autopilot start`): one process that opens the database (the embedded
 * Postgres in the data folder, or DATABASE_URL), applies the migrations, and runs the API, the
 * worker and the web app on 127.0.0.1. Docker keeps the API and the worker as separate services
 * on a Postgres server.
 */

/** The address the local app listens on: this computer only (the API has no auth yet). */
export const LOCAL_HOST = '127.0.0.1';

/** Where Facebook Login sends the person back on the local app (publishing/routes.ts). */
export const localRedirectUri = (port: number) =>
  `http://localhost:${port}/api/connections/meta/callback`;

/**
 * Where an own app's login (YouTube, LinkedIn, X; issue #46, part C) sends the person back on
 * the local app. The name is 127.0.0.1, the app's own address: Google recommends the loopback
 * IP over "localhost" for desktop apps
 * (https://developers.google.com/identity/protocols/oauth2/native-app), and X says "For local
 * development, use `http://127.0.0.1` (not `localhost`)"
 * (https://docs.x.com/resources/fundamentals/developer-apps). LinkedIn documents only HTTPS
 * redirect addresses for this flow; whether it accepts this one is not confirmed (the
 * Connections page says so).
 */
export const localAppRedirectUri = (port: number, provider: 'google' | 'linkedin' | 'x') =>
  `http://${LOCAL_HOST}:${port}/api/connections/apps/${provider}/callback`;

/** The built web app the local app serves. */
export const WEB_DIST = join(REPO_ROOT, 'apps', 'web', 'dist');

export interface LocalApp {
  url: string;
  /** The settings it runs on now (a brand switch restarts it on new ones). */
  readonly config: Config;
  /** What the database is, for the log. */
  database: string;
  /** Milliseconds from the call to listening, and of the database's open and migration. */
  timings: { openMs: number; migrateMs: number; totalMs: number };
  stop(): Promise<void>;
}

export interface LocalAppOptions {
  env?: NodeJS.ProcessEnv;
  /** The built web app; WEB_DIST by default. */
  webDir?: string;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** The HTTP request log (on by default). */
  httpLog?: boolean;
  /**
   * Where the keys the environment does not set are read from, and TOKEN_ENCRYPTION_KEY and
   * MEDIA_URL_SECRET generated into: the system keychain for `social-autopilot start`
   * (cli.ts), an in-memory store in tests. Without it, the environment only.
   */
  secrets?: SecretStore | UnavailableStore;
}

/**
 * The local app's settings from the environment: the media library defaults to the data folder,
 * the reminder links to this address, and HOST is always 127.0.0.1. Without BRAND_KIT_DIR, the
 * data folder's active brand kit (settings.json, brandKits.ts) is used, with its name and time
 * zone unless BRAND_NAME and PLAN_TIMEZONE are set.
 */
export function localConfig(env: NodeJS.ProcessEnv): { config: Config; notes: string[] } {
  const notes: string[] = [];
  const dataDir = resolveDataDir(env.DATA_DIR || undefined);
  const host = env.HOST?.trim();
  if (host && host !== LOCAL_HOST && host !== 'localhost') {
    notes.push(`HOST=${host} is ignored: the local app listens on ${LOCAL_HOST} only`);
  }
  const loaded = loadConfig({
    ...env,
    ...dataFolderBrandEnv(env, dataDir),
    DATA_DIR: dataDir,
    HOST: LOCAL_HOST,
    MEDIA_DIR: env.MEDIA_DIR || localMediaDir(dataDir),
  });
  const withUrl: Config = env.APP_URL
    ? loaded
    : { ...loaded, APP_URL: `http://${LOCAL_HOST}:${loaded.PORT}` };
  // Facebook Login comes back to this computer. Meta allows plain http only on "localhost"
  // addresses, and only while the app is in development mode
  // (https://developers.facebook.com/blog/post/2018/06/08/enforce-https-facebook-login/), so
  // the name is localhost, not 127.0.0.1.
  const config: Config = {
    ...withUrl,
    META_REDIRECT_URI: withUrl.META_REDIRECT_URI ?? localRedirectUri(withUrl.PORT),
    GOOGLE_REDIRECT_URI: withUrl.GOOGLE_REDIRECT_URI ?? localAppRedirectUri(withUrl.PORT, 'google'),
    LINKEDIN_REDIRECT_URI:
      withUrl.LINKEDIN_REDIRECT_URI ?? localAppRedirectUri(withUrl.PORT, 'linkedin'),
    X_REDIRECT_URI: withUrl.X_REDIRECT_URI ?? localAppRedirectUri(withUrl.PORT, 'x'),
  };
  return { config, notes };
}

interface Launched {
  config: Config;
  stop(): Promise<void>;
}

export async function startLocalApp(options: LocalAppOptions = {}): Promise<LocalApp> {
  const started = performance.now();
  const log = options.log ?? ((m: string) => console.log(m));
  const warn = options.warn ?? ((m: string) => console.warn(`warning: ${m}`));
  const webDir = options.webDir ?? WEB_DIST;
  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error(`the web app is not built (${webDir}): run \`npm run build\` first`);
  }
  const loaded = await loadSecrets(options.env ?? process.env, options.secrets ?? null, {
    generate: true,
  });
  for (const note of loaded.notes) warn(note);
  if (loaded.fromKeychain.length > 0) {
    log(`keys from the keychain: ${loaded.fromKeychain.join(', ')}`);
  }
  for (const name of loaded.generated) log(`generated ${name} into the keychain`);
  const env = loaded.env;
  const { config, notes } = localConfig(env);
  for (const note of notes) warn(note);

  const opening = performance.now();
  // The assistant's MCP server may hold the folder for a few seconds; wait for it.
  const database = await openDatabase(config, { role: 'app', waitForMcpMs: 30_000 });
  const openMs = performance.now() - opening;
  const stops: Array<() => Promise<void>> = [() => database.close()];
  const stop = async () => {
    // The HTTP server first, then the worker (its running jobs finish), then the database.
    for (const step of stops.splice(0).reverse()) {
      await step().catch((error: unknown) => warn(`while stopping: ${String(error)}`));
    }
  };

  try {
    log(`database: ${database.description}`);
    const migrating = performance.now();
    const { error, results } = await migrateToLatest(database.db);
    const migrateMs = performance.now() - migrating;
    for (const result of results ?? []) {
      if (result.status === 'Success') log(`migration applied: ${result.migrationName}`);
    }
    if (error) throw new Error(`migration failed: ${String(error)}`, { cause: error });

    let current: Launched | null = null;
    let restarting: Promise<void> | null = null;
    /**
     * A brand switch or a new brand kit (brandKits.ts): the worker, the API and the runtime
     * start again on the data folder's new active brand, on the same database and address. The
     * request that asked for it gets its answer first. Should the new brand not start, the app
     * starts again on the one it had.
     */
    const restart = (): void => {
      restarting ??= (async () => {
        await new Promise((done) => setTimeout(done, 50));
        const before = current;
        if (!before) return;
        current = null;
        await before.stop();
        try {
          current = await launch(localConfig(env).config);
        } catch (error) {
          warn(
            `could not switch the brand: ${error instanceof Error ? error.message : String(error)}`,
          );
          current = await launch(before.config);
        }
      })()
        .catch((error: unknown) => warn(`the app could not start again: ${String(error)}`))
        .finally(() => {
          restarting = null;
        });
    };
    const launch = async (launchConfig: Config): Promise<Launched> => {
      const runtime = await createRuntime(launchConfig, database.db, {
        env,
        log,
        warn,
        keychainKeys: loaded.fromKeychain,
        ...(options.secrets ? { secrets: options.secrets } : {}),
        onBrandChange: () => {
          restart();
          return 'restarting';
        },
      });
      const parts: Array<() => Promise<void>> = [];
      const stopParts = async () => {
        for (const step of parts.splice(0).reverse()) {
          await step().catch((error: unknown) => warn(`while stopping: ${String(error)}`));
        }
      };
      try {
        const boss = new PgBoss(database.boss);
        boss.on('error', (e) => console.error('pg-boss error:', e));
        await boss.start();
        parts.push(() => boss.stop({ graceful: true }));
        await registerJobs(boss, runtime, log);

        const app = createApiServer(launchConfig, database.db, runtime, {
          web: { dir: webDir },
          logger: options.httpLog ?? true,
        });
        parts.push(() => app.close());
        await app.listen({ port: launchConfig.PORT, host: LOCAL_HOST });
        // So the assistant's MCP server finds this app and talks to it instead of the folder.
        if (database.kind === 'embedded' && launchConfig.DATA_DIR) {
          const removeInfo = writeAppInfo(launchConfig.DATA_DIR, {
            pid: process.pid,
            url: `http://${LOCAL_HOST}:${launchConfig.PORT}`,
          });
          parts.push(async () => removeInfo());
        }
      } catch (error) {
        await stopParts();
        throw error;
      }
      return { config: launchConfig, stop: stopParts };
    };
    current = await launch(config);
    stops.push(async () => {
      await restarting?.catch(() => undefined);
      await current?.stop();
      current = null;
    });
    const url = `http://${LOCAL_HOST}:${config.PORT}`;
    return {
      url,
      get config() {
        return current?.config ?? config;
      },
      database: database.description,
      timings: {
        openMs: Math.round(openMs),
        migrateMs: Math.round(migrateMs),
        totalMs: Math.round(performance.now() - started),
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
