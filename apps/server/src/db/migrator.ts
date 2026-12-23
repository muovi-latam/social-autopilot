import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Kysely } from 'kysely';
import { FileMigrationProvider, Migrator } from 'kysely/migration';
import type { MigrationResultSet } from 'kysely/migration';

/** Applies every pending migration in ./migrations, in file-name order. */
export function migrateToLatest<DB>(
  db: Kysely<DB>,
  options: { schema?: string } = {},
): Promise<MigrationResultSet> {
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: path.join(import.meta.dirname, 'migrations'),
    }),
    ...(options.schema ? { migrationTableSchema: options.schema } : {}),
  });
  return migrator.migrateToLatest();
}
