import { PgBoss } from 'pg-boss';
import { loadConfig, requireDatabaseUrl } from './config.js';
import { createDatabase } from './db/database.js';
import { createRuntime } from './runtime.js';
import { registerJobs } from './workerJobs.js';

const config = loadConfig();
const url = requireDatabaseUrl(config, 'the worker');
const db = createDatabase(url);
const runtime = await createRuntime(config, db);
const boss = new PgBoss(url);
boss.on('error', (error) => console.error('pg-boss error:', error));

await boss.start();
await registerJobs(boss, runtime);

const shutdown = async () => {
  await boss.stop({ graceful: true });
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
