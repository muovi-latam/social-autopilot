import { buildApp } from './app.js';
import { budgetPolicyFrom, loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { createRepository } from './repository.js';
import { createRuntime } from './runtime.js';

const config = loadConfig();
const db = createDatabase(config.DATABASE_URL);
const runtime = await createRuntime(config, db);
const app = buildApp(
  createRepository(db, budgetPolicyFrom(config), runtime, {
    timeZone: config.PLAN_TIMEZONE,
    secureCookie: config.META_REDIRECT_URI?.startsWith('https:') ?? false,
  }),
  { logger: true },
);

const shutdown = async () => {
  await app.close();
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

// TODO(auth): no authentication yet; HOST defaults to 127.0.0.1 so the API stays local.
await app.listen({ port: config.PORT, host: config.HOST });
