import { loadConfig, requireDatabaseUrl } from './config.js';
import { createDatabase } from './db/database.js';
import { createRuntime } from './runtime.js';
import { createApiServer } from './server.js';

const config = loadConfig();
const db = createDatabase(requireDatabaseUrl(config, 'the API server'));
const runtime = await createRuntime(config, db);
const app = createApiServer(config, db, runtime);

const shutdown = async () => {
  await app.close();
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

// TODO(auth): no authentication yet; HOST defaults to 127.0.0.1 so the API stays local.
await app.listen({ port: config.PORT, host: config.HOST });
