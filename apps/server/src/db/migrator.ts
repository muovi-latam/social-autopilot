import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { Migration, MigrationProvider, MigrationResultSet } from 'kysely/migration';

/**
 * Loads every migration file in a folder, in file-name order. Kysely's FileMigrationProvider
 * imports a bare path, which Node's ESM loader refuses on Windows ("absolute paths must be
 * valid file:// URLs"), so each file is imported through its file URL instead.
 */
export class FileUrlMigrationProvider implements MigrationProvider {
  constructor(private readonly folder: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const migrations: Record<string, Migration> = {};
    const files = (await fs.readdir(this.folder)).sort();
    for (const file of files) {
      const isModule = /\.(js|ts|mjs|mts)$/.test(file) && !file.endsWith('.d.ts');
      if (!isModule) continue;
      const mod = (await import(pathToFileURL(path.join(this.folder, file)).href)) as {
        up?: Migration['up'];
        down?: Migration['down'];
        default?: Migration;
      };
      const migration: Migration | undefined =
        typeof mod.up === 'function' ? { up: mod.up, down: mod.down } : mod.default;
      if (migration?.up) migrations[file.replace(/\.[^.]+$/, '')] = migration;
    }
    return migrations;
  }
}

/** Applies every pending migration in ./migrations, in file-name order. */
export function migrateToLatest<DB>(
  db: Kysely<DB>,
  options: { schema?: string } = {},
): Promise<MigrationResultSet> {
  const migrator = new Migrator({
    db,
    provider: new FileUrlMigrationProvider(path.join(import.meta.dirname, 'migrations')),
    ...(options.schema ? { migrationTableSchema: options.schema } : {}),
  });
  return migrator.migrateToLatest();
}
