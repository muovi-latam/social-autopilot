import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './config.js';

/**
 * `social-autopilot <command>`. `start` runs the local app: the API, the worker and the web app
 * in one process, on 127.0.0.1, with the database in the data folder unless DATABASE_URL is set.
 */
const USAGE = `Usage: social-autopilot <command>

Commands:
  start     Run the app on this computer: http://127.0.0.1:3000 (PORT to change it).
            The data stays in DATA_DIR (default: the system's folder for app data),
            or in the Postgres server of DATABASE_URL when it is set.
  keys      Keep API keys in the system keychain: keys set NAME, keys list,
            keys delete NAME (social-autopilot keys help).
  mcp       Run the MCP server on stdin/stdout, for your own assistant (Claude Desktop or
            any MCP client). It talks to the running app if there is one, and opens the
            data folder itself otherwise; when a tool sends a person to the dashboard, it
            starts the app itself (MCP_DASHBOARD=off to never do that). It never approves,
            schedules or publishes.
  help      Show this help.

Settings are read from the environment and from the .env file of the repository, if any.
Keys the environment does not set are read from the system keychain (USE_KEYCHAIN=false
turns that off).`;

/** The repository's .env, as the dev scripts read it; the environment wins over it. */
function loadEnvFile(): void {
  const file = join(REPO_ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

async function start(): Promise<void> {
  loadEnvFile();
  const { startLocalApp } = await import('./local.js');
  const { secretStoreFor } = await import('./secrets/store.js');
  const app = await startLocalApp({ secrets: await secretStoreFor(process.env) });
  console.log(
    `social-autopilot is running at ${app.url} (${app.database}; started in ${app.timings.totalMs} ms). ` +
      'Press Ctrl+C to stop.',
  );
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: stopping…`);
    app.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

async function mcp(): Promise<void> {
  // stdout carries the protocol: everything else goes to stderr.
  console.log = (...args: unknown[]) => console.error(...args);
  loadEnvFile();
  const [
    { localConfig },
    { createBackend },
    { createMcpServer },
    { StdioServerTransport },
    { loadSecrets },
    { secretStoreFor },
    { startDashboard },
  ] = await Promise.all([
    import('./local.js'),
    import('./mcp/backend.js'),
    import('./mcp/server.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('./secrets/load.js'),
    import('./secrets/store.js'),
    import('./mcp/dashboard.js'),
  ]);
  // The keys the environment does not set come from the keychain, as for `start`; nothing
  // is generated here (only the app does that, at its start).
  const secrets = await secretStoreFor(process.env);
  const loaded = await loadSecrets(process.env, secrets);
  for (const note of loaded.notes) console.error(`warning: ${note}`);
  const { config } = localConfig(loaded.env);
  const backend = createBackend({
    config,
    // The data folder's active brand is read again whenever the folder is opened.
    reloadConfig: () => localConfig(loaded.env).config,
    env: loaded.env,
    runtimeOptions: { keychainKeys: loaded.fromKeychain },
    // The dashboard, when a tool sends a person there and no app is running (MCP_DASHBOARD).
    ...(config.MCP_DASHBOARD === 'on-demand'
      ? { startDashboard: () => startDashboard({ env: process.env, secrets }) }
      : {}),
  });
  const server = createMcpServer(backend, version());
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void backend
      .close()
      .catch((error: unknown) => console.error(error))
      .finally(() => process.exit(0));
  };
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await server.connect(new StdioServerTransport());
  console.error('social-autopilot MCP server ready on stdio');
}

const version = () =>
  (
    JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

async function keys(args: string[]): Promise<number> {
  loadEnvFile();
  const { secretStoreFor } = await import('./secrets/store.js');
  const { readSecretFromStdin, runKeysCommand } = await import('./secrets/keysCommand.js');
  return runKeysCommand(args, {
    env: process.env,
    store: await secretStoreFor(process.env),
    readSecret: readSecretFromStdin,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'start') await start();
  else if (command === 'keys') process.exitCode = await keys(rest);
  else if (command === 'mcp') await mcp();
  else if (command === '--version' || command === '-v') console.log(version());
  else if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
  } else {
    console.error(`unknown command: ${command}\n\n${USAGE}`);
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`social-autopilot: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
