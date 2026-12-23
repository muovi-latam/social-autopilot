import { loadConfig } from '../config.js';
import { openDatabase } from './database.js';
import { migrateToLatest } from './migrator.js';

/** `npm run db:migrate`: DATABASE_URL, or the local app's data folder without it. */
async function main() {
  const database = await openDatabase(loadConfig());
  console.log(`database: ${database.description}`);
  try {
    const { error, results } = await migrateToLatest(database.db);
    for (const result of results ?? []) {
      console.log(
        `${result.status === 'Success' ? 'applied' : result.status}: ${result.migrationName}`,
      );
    }
    if (results?.length === 0) console.log('no pending migrations');
    if (error) {
      console.error('migration failed:', error);
      process.exitCode = 1;
    }
  } finally {
    await database.close();
  }
}

await main();
