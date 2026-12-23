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
