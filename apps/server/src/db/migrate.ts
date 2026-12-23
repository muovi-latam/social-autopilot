import { promises as fs } from 'node:fs';
import path from 'node:path';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import { loadConfig } from '../config.js';
import { createDatabase } from './database.js';

/** Applies every pending migration in ./migrations, in file-name order. */
async function main() {
  const { DATABASE_URL } = loadConfig();
  const db = createDatabase(DATABASE_URL);
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(import.meta.dirname, 'migrations'),
    }),
  });

  const { error, results } = await migrator.migrateToLatest();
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
