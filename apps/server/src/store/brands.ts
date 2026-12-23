import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';

export interface Brand {
  id: string;
  slug: string;
  name: string;
}

export async function createBrand(
  db: Kysely<Database>,
  input: { slug: string; name: string },
): Promise<Brand> {
  return db
    .insertInto('brands')
    .values({ slug: input.slug, name: input.name })
    .returning(['id', 'slug', 'name'])
    .executeTakeFirstOrThrow();
}

export async function brandExists(db: Kysely<Database>, brandId: string): Promise<boolean> {
  const row = await db
    .selectFrom('brands')
    .select('id')
    .where('id', '=', brandId)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Creates the brand with this slug, or renames the existing one: the brand kit folder is the
 * source of truth, so starting the server or the worker keeps the row in step with it.
 */
export async function upsertBrand(
  db: Kysely<Database>,
  input: { slug: string; name: string },
): Promise<Brand> {
  return db
    .insertInto('brands')
    .values({ slug: input.slug, name: input.name })
    .onConflict((oc) =>
      oc.column('slug').doUpdateSet((eb) => ({
        name: eb.ref('excluded.name'),
        updated_at: new Date(),
      })),
    )
    .returning(['id', 'slug', 'name'])
    .executeTakeFirstOrThrow();
}
