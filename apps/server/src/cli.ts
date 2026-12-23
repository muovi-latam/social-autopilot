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
  help      Show this help.

Settings are read from the environment and from the .env file of the repository, if any.`;

/** The repository's .env, as the dev scripts read it; the environment wins over it. */
function loadEnvFile(): void {
  const file = join(REPO_ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

async function start(): Promise<void> {
  loadEnvFile();
  const { startLocalApp } = await import('./local.js');
  const app = await startLocalApp();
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

const version = () =>
  (
    JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

const [command] = process.argv.slice(2);
try {
  if (command === 'start') await start();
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
