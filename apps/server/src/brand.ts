import type { Kysely } from 'kysely';
import type { BrandKit } from '@social-autopilot/core';
import { loadBrandKit } from '@social-autopilot/core/node';
import type { Config } from './config.js';
import { isDevelopment, resolveConfigPath } from './config.js';
import type { Database } from './db/types.js';
import type { Brand } from './store/index.js';
import { upsertBrand } from './store/index.js';

export interface LoadedBrand {
  brand: Brand;
  kit: BrandKit;
}

/** The committed fictional kit, used in development when BRAND_KIT_DIR is not set. */
export const EXAMPLE_KIT_DIR = 'brands/example';

/**
 * Loads the brand kit (BRAND_KIT_DIR) and creates or updates its `brands` row; the slug is the
 * kit folder's name. In development a missing BRAND_KIT_DIR falls back to the fictional example
 * kit with a warning; in production it is required.
 */
export async function bootstrapBrand(
  db: Kysely<Database>,
  config: Pick<Config, 'BRAND_KIT_DIR' | 'BRAND_NAME' | 'NODE_ENV'>,
  warn: (message: string) => void,
): Promise<LoadedBrand> {
  let dir = config.BRAND_KIT_DIR;
  if (!dir) {
    if (!isDevelopment(config)) {
      throw new Error(
        'BRAND_KIT_DIR is required: the folder of your brand kit (see brands/example)',
      );
    }
    warn(`BRAND_KIT_DIR is not set; using ${EXAMPLE_KIT_DIR} (development only)`);
    dir = EXAMPLE_KIT_DIR;
  }
  const kit = await loadBrandKit(resolveConfigPath(dir));
  const brand = await upsertBrand(db, { slug: kit.id, name: config.BRAND_NAME ?? kit.id });
  return { brand, kit };
}
