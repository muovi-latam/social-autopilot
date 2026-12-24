import type { Kysely } from 'kysely';
import type { BrandKit } from '@social-autopilot/core';
import { loadBrandKit } from '@social-autopilot/core/node';
import type { Config } from './config.js';
import { isDevelopment, resolveConfigPath } from './config.js';
import type { Database } from './db/types.js';
import type { CreateBrandKitInput, CreatedBrandKit, DataFolderBrand } from './brandKits.js';
import {
  createBrandKit,
  isDataFolderKit,
  listDataFolderBrands,
  realOr,
  setActiveDataFolderBrand,
} from './brandKits.js';
import type { BrandChange, Runtime } from './runtime.js';
import { StoreError } from './store/errors.js';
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
    warn(
      `no brand kit of your own yet (BRAND_KIT_DIR, or one created in the data folder); using ${EXAMPLE_KIT_DIR} (development only)`,
    );
    dir = EXAMPLE_KIT_DIR;
  }
  const kit = await loadBrandKit(resolveConfigPath(dir));
  const brand = await upsertBrand(db, { slug: kit.id, name: config.BRAND_NAME ?? kit.id });
  return { brand, kit };
}

/** True when the folder is (or links to) the committed example kit. */
export const isExampleKit = (dir: string) =>
  realOr(dir) === realOr(resolveConfigPath(EXAMPLE_KIT_DIR));

/**
 * Where the running brand kit comes from: the committed `example`, the data folder
 * (`data_folder`, created there and made active), or a folder BRAND_KIT_DIR names (`configured`).
 */
export type KitSource = 'example' | 'data_folder' | 'configured';

export function kitSource(dir: string, dataDir: string | undefined): KitSource {
  if (isExampleKit(dir)) return 'example';
  return isDataFolderKit(dir, dataDir) ? 'data_folder' : 'configured';
}

type BrandRuntime = Pick<Runtime, 'config' | 'brand' | 'brandChanged'>;

/** The kit folder the runtime runs on (BRAND_KIT_DIR, else the example). */
const runningKitDir = (config: Pick<Config, 'BRAND_KIT_DIR'>) =>
  resolveConfigPath(config.BRAND_KIT_DIR ?? EXAMPLE_KIT_DIR);

const dataDirOf = (runtime: BrandRuntime): string => {
  const dataDir = runtime.config.DATA_DIR;
  if (!dataDir) {
    throw new StoreError(
      'conflict',
      'brand kits are kept in the data folder of the local app or the Claude Desktop extension; on a server, set BRAND_KIT_DIR to a kit folder instead',
    );
  }
  return dataDir;
};

export interface BrandChangeResult {
  applies: BrandChange;
  note: string;
}

function noteFor(applies: BrandChange): string {
  if (applies === 'restarting')
    return 'The app is starting again on this brand; it takes a few seconds.';
  if (applies === 'next_call') return 'The next call runs on this brand.';
  return 'The app runs on this brand once it is restarted.';
}

/** Starts a blank kit in the data folder and makes it the active brand (brandKits.ts). */
export async function startOwnBrandKit(
  runtime: BrandRuntime,
  input: CreateBrandKitInput,
): Promise<CreatedBrandKit & BrandChangeResult> {
  const dataDir = dataDirOf(runtime);
  const created = await createBrandKit(dataDir, input, resolveConfigPath(EXAMPLE_KIT_DIR));
  const running = runningKitDir(runtime.config);
  // An explicit BRAND_KIT_DIR wins over the data folder's active brand.
  if (kitSource(running, dataDir) === 'configured') {
    return {
      ...created,
      applies: 'restart_required',
      note: `BRAND_KIT_DIR is set (${running}) and wins: this kit is used once BRAND_KIT_DIR is removed and the app restarted.`,
    };
  }
  const applies = runtime.brandChanged();
  return { ...created, applies, note: noteFor(applies) };
}

/** Makes another kit of the data folder the active brand. */
export async function switchBrand(
  runtime: BrandRuntime,
  slug: string,
): Promise<DataFolderBrand & BrandChangeResult> {
  const dataDir = dataDirOf(runtime);
  const running = runningKitDir(runtime.config);
  if (kitSource(running, dataDir) === 'configured') {
    throw new StoreError(
      'conflict',
      `BRAND_KIT_DIR is set (${running}) and wins: remove it to switch between the data folder's brands`,
    );
  }
  const brand = await setActiveDataFolderBrand(dataDir, slug);
  const applies = runtime.brandChanged();
  return { ...brand, applies, note: noteFor(applies) };
}

/** The data folder's kits, for the header's switch. */
export async function brandKitsView(runtime: BrandRuntime) {
  const dataDir = runtime.config.DATA_DIR;
  const source = kitSource(runningKitDir(runtime.config), dataDir);
  const active = runtime.brand.brand.slug;
  const brands = dataDir ? await listDataFolderBrands(dataDir) : [];
  const canSwitch = Boolean(dataDir) && source !== 'configured';
  return {
    active,
    source,
    brands: brands.map((b) => ({
      slug: b.slug,
      name: b.name,
      active: b.slug === active && source === 'data_folder',
    })),
    canSwitch,
    note: !dataDir
      ? 'Brand kits in the data folder are for the local app; this server runs on BRAND_KIT_DIR.'
      : source === 'configured'
        ? "BRAND_KIT_DIR is set and wins: remove it to switch between the data folder's brands."
        : "Switching starts the app's worker and API again on the other brand (a few seconds); the data of every brand stays.",
  };
}
