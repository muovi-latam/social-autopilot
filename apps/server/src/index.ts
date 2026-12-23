import { buildApp } from './app.js';
import { budgetPolicyFrom, loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { createRepository } from './repository.js';

const config = loadConfig();
const db = createDatabase(config.DATABASE_URL);
const app = buildApp(createRepository(db, budgetPolicyFrom(config)), { logger: true });

const shutdown = async () => {
  await app.close();
  await db.destroy();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
