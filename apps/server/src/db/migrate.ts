import { loadConfig } from '../config.js';
import { createDatabase } from './database.js';
import { migrateToLatest } from './migrator.js';

async function main() {
  const { DATABASE_URL } = loadConfig();
  const db = createDatabase(DATABASE_URL);
  const { error, results } = await migrateToLatest(db);
  for (const result of results ?? []) {
    console.log(
      `${result.status === 'Success' ? 'applied' : result.status}: ${result.migrationName}`,
    );
  }
  if (results?.length === 0) console.log('no pending migrations');
  await db.destroy();
  if (error) {
    console.error('migration failed:', error);
    process.exitCode = 1;
  }
}

await main();
