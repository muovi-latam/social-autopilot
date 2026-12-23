import { sql } from 'kysely';
import { createDatabase } from '../db/database.js';

/**
 * Test schemas are dropped here, once every test file has finished, and not by each file.
 * Kysely's migrator lists the tables of every schema in the database (has_schema_privilege
 * and pg_get_serial_sequence on each one), so a file dropping its schema while another file
 * migrates makes that migration fail with "schema test_... does not exist".
 */
async function dropTestSchemas(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL;
  // Only the Postgres backend uses schemas; the embedded one is a new database per file.
  if (!url || process.env.TEST_DB_BACKEND === 'pglite') return;
  const db = createDatabase(url, { max: 1 });
  try {
    const { rows } = await sql<{ name: string }>`
      select nspname as name from pg_namespace where nspname like 'test\\_%'
    `.execute(db);
    for (const { name } of rows) {
      await sql`drop schema if exists ${sql.id(name)} cascade`.execute(db);
    }
  } finally {
    await db.destroy();
  }
}

export async function setup(): Promise<() => Promise<void>> {
  await dropTestSchemas();
  return dropTestSchemas;
}
