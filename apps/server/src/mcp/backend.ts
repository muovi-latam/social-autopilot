import type { Config } from '../config.js';
import type { AssistantOps, ToolResult } from '../assistant/operations.js';
import { assistantRuntime, createAssistantOps, runTool } from '../assistant/operations.js';
import { CLIENT_HEADER, CLIENT_VALUE } from '../assistant/routes.js';
import { readAppInfo, readDataDirLock, resolveDataDir } from '../db/dataDir.js';
import { openDatabase } from '../db/database.js';
import { migrateToLatest } from '../db/migrator.js';
import type { RuntimeOptions } from '../runtime.js';
import { createRuntime } from '../runtime.js';

/**
 * Where the MCP server's tools run (issue #45). The embedded database can be opened by one
 * process at a time, so:
 *
 * - When the local app (`social-autopilot start`) holds the data folder, every call goes to its
 *   API on 127.0.0.1 (`POST /api/assistant/tools/:name`), where the same operations run on the
 *   app's own runtime. The app writes where it listens into the data folder
 *   (`social-autopilot.app.json`, next to the lock), so the address is never guessed.
 * - Otherwise the MCP server opens the folder itself for the call, runs the operation, and gives
 *   the folder back after a few idle seconds. The local app, if started meanwhile, waits for it
 *   (the lock file says the holder is the MCP server).
 * - With DATABASE_URL (a Postgres server) the MCP server always opens the database itself:
 *   Postgres takes any number of processes.
 * - The tools whose result sends a person to the dashboard (DASHBOARD_TOOLS) need the app: when
 *   none is running and `startDashboard` is given (MCP_DASHBOARD=on-demand, the default), the
 *   MCP server gives the folder back, starts the local app in its own process, and from then on
 *   every call goes to it, until the MCP server stops. That way an approval link works with no
 *   terminal (the Claude Desktop extension), and the worker renders the previews.
 *
 * Calls are run one at a time, in order.
 */

/**
 * The tools that send a person to the dashboard (topics to approve, a post to approve) or queue
 * work for the app's worker (the preview render of a draft).
 */
export const DASHBOARD_TOOLS: ReadonlySet<string> = new Set([
  'propose_topics',
  'submit_draft',
  'revise_post',
  'request_approval',
]);

/** The local app, started by the MCP server itself. */
export interface StartedDashboard {
  url: string;
  stop(): Promise<void>;
}

export interface Backend {
  call(name: string, input: unknown): Promise<ToolResult>;
  close(): Promise<void>;
}

/** The HTTP side: the running app's assistant route, and nothing else. */
export function httpToolUrl(appUrl: string, name: string): string {
  if (!/^[a-z_]{1,40}$/.test(name)) throw new Error(`invalid tool name ${name}`);
  return `${appUrl.replace(/\/+$/, '')}/api/assistant/tools/${name}`;
}

export async function callRunningApp(
  appUrl: string,
  name: string,
  input: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<ToolResult> {
  let response: Response;
  try {
    response = await fetchImpl(httpToolUrl(appUrl, name), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_HEADER]: CLIENT_VALUE },
      body: JSON.stringify(input ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'unavailable',
        message: `the running app at ${appUrl} did not answer: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
  const body = (await response.json().catch(() => null)) as ToolResult | { error?: string } | null;
  if (response.ok && body && 'ok' in body) return body;
  return {
    ok: false,
    error: {
      code: 'unavailable',
      message: `the running app answered ${response.status}: ${(body as { error?: string } | null)?.error ?? 'no result'}`,
    },
  };
}

export interface DirectBackendOptions {
  config: Config;
  /**
   * The settings again, when the folder is opened after the active brand changed (a new kit,
   * a switch): the local app's ones are read from the data folder's settings. `config` by
   * default.
   */
  reloadConfig?: () => Config;
  env: Record<string, string | undefined>;
  log?: (message: string) => void;
  /** How long the folder stays open after the last call. */
  idleMs?: number;
  /** How long to wait for a starting app to say where it listens. */
  appStartWaitMs?: number;
  runtimeOptions?: Omit<RuntimeOptions, 'env' | 'log' | 'warn'>;
  fetch?: typeof fetch;
  /**
   * Starts the local app in this process, for DASHBOARD_TOOLS when no app is running (embedded
   * database only). Without it those tools run on the folder like the others.
   */
  startDashboard?: () => Promise<StartedDashboard>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Session {
  ops: AssistantOps;
  close(): Promise<void>;
}

export function createBackend(options: DirectBackendOptions): Backend & {
  /** `app` when the last call went to the running app, `direct` when it opened the database. */
  lastRoute(): 'app' | 'direct' | null;
} {
  const { config, env } = options;
  const log = options.log ?? ((m: string) => console.error(m));
  const idleMs = options.idleMs ?? 5_000;
  const embedded = !config.DATABASE_URL;
  const dataDir = embedded ? resolveDataDir(config.DATA_DIR) : null;
  let session: Promise<Session> | null = null;
  let idle: NodeJS.Timeout | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let route: 'app' | 'direct' | null = null;
  let dashboard: StartedDashboard | null = null;
  /** Set once starting the dashboard failed: the tools then run on the folder. */
  let dashboardFailed = false;

  /** Set when a call changed the active brand: the session is closed after it. */
  let brandChanged = false;

  async function openSession(): Promise<Session> {
    const database = await openDatabase(config, { role: 'mcp', waitForMcpMs: 15_000 });
    try {
      const { error } = await migrateToLatest(database.db);
      if (error) throw new Error(`migration failed: ${String(error)}`, { cause: error });
      const runtime = await createRuntime(options.reloadConfig?.() ?? config, database.db, {
        ...options.runtimeOptions,
        env,
        log: () => undefined,
        warn: (m) => log(`warning: ${m}`),
        onBrandChange: () => {
          brandChanged = true;
          return 'next_call';
        },
      });
      return { ops: createAssistantOps(assistantRuntime(runtime)), close: () => database.close() };
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  async function closeSession(): Promise<void> {
    if (idle) clearTimeout(idle);
    idle = null;
    const open = session;
    session = null;
    if (open) await (await open.catch(() => null))?.close();
  }

  /** The running app, waiting a little while it starts; null when it is not running. */
  async function runningApp(): Promise<string | null> {
    if (!dataDir) return null;
    const until = Date.now() + (options.appStartWaitMs ?? 15_000);
    for (;;) {
      const holder = readDataDirLock(dataDir);
      if (!holder || holder.role !== 'app') return null;
      const info = readAppInfo(dataDir);
      if (info) return info.url;
      if (Date.now() >= until) {
        throw new Error(
          `the app (process ${holder.pid}) holds the data folder but does not say where it listens yet; try again in a moment`,
        );
      }
      await sleep(250);
    }
  }

  /** The app this process started, starting it now if this tool needs it; null otherwise. */
  async function ownDashboard(name: string): Promise<string | null> {
    if (dashboard) return dashboard.url;
    if (!options.startDashboard || !embedded || dashboardFailed || !DASHBOARD_TOOLS.has(name)) {
      return null;
    }
    // The app opens the folder itself: give it back first.
    await closeSession();
    try {
      dashboard = await options.startDashboard();
      log(`started the dashboard at ${dashboard.url}`);
      return dashboard.url;
    } catch (error) {
      dashboardFailed = true;
      log(
        `warning: could not start the dashboard (${error instanceof Error ? error.message : String(error)}); the tools run on the data folder`,
      );
      return null;
    }
  }

  async function callNow(name: string, input: unknown): Promise<ToolResult> {
    const own = await ownDashboardOrRunning(name);
    if (own) {
      route = 'app';
      return callRunningApp(own, name, input, options.fetch);
    }
    if (!session) session = openSession();
    if (idle) clearTimeout(idle);
    let opened: Session;
    try {
      opened = await session;
    } catch (error) {
      session = null;
      throw error;
    }
    route = 'direct';
    try {
      return await runTool(opened.ops, name, input);
    } finally {
      if (brandChanged) {
        // The runtime holds the old brand: the next call opens the folder on the new one.
        brandChanged = false;
        await closeSession();
      } else {
        idle = setTimeout(() => void closeSession(), idleMs);
        idle.unref();
      }
    }
  }

  /** Where the call goes over HTTP: the app this process started, a running app, or null. */
  async function ownDashboardOrRunning(name: string): Promise<string | null> {
    if (dashboard) return dashboard.url;
    if (!session) {
      const url = await runningApp();
      if (url) return url;
    }
    return ownDashboard(name);
  }

  return {
    call(name, input) {
      const result = queue.then(() => callNow(name, input));
      queue = result.catch(() => undefined);
      return result.catch((error: unknown): ToolResult => ({
        ok: false,
        error: {
          code: 'unavailable',
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    },
    async close() {
      await queue;
      await closeSession();
      const started = dashboard;
      dashboard = null;
      await started?.stop();
    },
    lastRoute: () => route,
  };
}
