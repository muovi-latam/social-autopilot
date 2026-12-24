import type { Readable } from 'node:stream';
import type { Kysely } from 'kysely';
import sharp from 'sharp';
import type { Config } from '../config.js';
import type { Database } from '../db/types.js';
import type { MediaStore } from '../media/store.js';
import type { SecretStore, UnavailableStore } from '../secrets/store.js';
import { isUnavailable } from '../secrets/store.js';
import type { PublishingSetup } from './connections.js';
import { META_APP_NAMES } from './connections.js';
import type { SignedMediaConfig, SignedMediaExt } from './signedMedia.js';
import { SIGNED_MEDIA_EXTENSIONS, verifySignedMedia } from './signedMedia.js';
import { createTokenCipher } from './tokenCrypto.js';

/**
 * What the API mode needs from the environment, read once at start (the Meta app can also be
 * saved later from the Connections page, into the keychain: connections.ts). Without
 * TOKEN_ENCRYPTION_KEY, the Meta app (META_APP_ID, META_APP_SECRET, META_REDIRECT_URI) and the
 * public media URLs (PUBLIC_BASE_URL, MEDIA_URL_SECRET), the API mode stays off: it cannot be
 * turned on from the Connections page, and the publishing sweep does nothing. Manual mode works
 * without any of them.
 */
export function publishingSetupFromConfig(
  config: Config,
  options: { keychainKeys?: readonly string[] } = {},
): PublishingSetup & { media: SignedMediaConfig | null } {
  const missing: string[] = [];
  if (!config.TOKEN_ENCRYPTION_KEY) missing.push('TOKEN_ENCRYPTION_KEY');
  if (!config.META_APP_ID) missing.push('META_APP_ID');
  if (!config.META_APP_SECRET) missing.push('META_APP_SECRET');
  if (!config.META_REDIRECT_URI) missing.push('META_REDIRECT_URI');
  if (!config.PUBLIC_BASE_URL) missing.push('PUBLIC_BASE_URL');
  if (!config.MEDIA_URL_SECRET) missing.push('MEDIA_URL_SECRET');
  const cipher = config.TOKEN_ENCRYPTION_KEY
    ? createTokenCipher(config.TOKEN_ENCRYPTION_KEY, config.TOKEN_ENCRYPTION_OLD_KEYS ?? [])
    : null;
  const meta =
    config.META_APP_ID && config.META_APP_SECRET && config.META_REDIRECT_URI
      ? {
          appId: config.META_APP_ID,
          appSecret: config.META_APP_SECRET,
          redirectUri: config.META_REDIRECT_URI,
        }
      : null;
  const media =
    config.PUBLIC_BASE_URL && config.MEDIA_URL_SECRET
      ? {
          baseUrl: config.PUBLIC_BASE_URL,
          secret: config.MEDIA_URL_SECRET,
          ttlSeconds: config.PUBLIC_MEDIA_URL_TTL_SECONDS,
        }
      : null;
  // The environment wins over the keychain (secrets/load.ts): a value it set cannot be changed
  // from the Connections page.
  const fromKeychain = new Set(options.keychainKeys ?? []);
  const inEnvironment = (['META_APP_ID', 'META_APP_SECRET'] as const).some(
    (name) => config[name] !== undefined && !fromKeychain.has(name),
  );
  const metaAppSource = inEnvironment
    ? 'environment'
    : config.META_APP_ID || config.META_APP_SECRET
      ? 'keychain'
      : null;
  return {
    cipher,
    meta,
    publicMedia: media !== null,
    missing,
    media,
    redirectUri: config.META_REDIRECT_URI ?? null,
    metaAppSource,
  };
}

export interface SignedFile {
  body: Readable | Buffer;
  contentType: string;
  size: number | null;
}

/**
 * Opens a rendered file for a signed URL: the signature must be right and current, the file
 * must belong to a render of the post the URL was signed for, and the extension must fit the
 * file (`jpg` converts an image to JPEG for Instagram). Null for anything else: the route says
 * 404 without saying why.
 */
export function createSignedMediaOpener(deps: {
  db: Kysely<Database>;
  store: MediaStore;
  media: SignedMediaConfig | null;
  log?: (message: string) => void;
}) {
  const log = deps.log ?? (() => undefined);
  return async (input: {
    fileId: string;
    ext: string;
    postId: string;
    exp: string;
    sig: string;
  }): Promise<SignedFile | null> => {
    if (!deps.media) return null;
    if (!(SIGNED_MEDIA_EXTENSIONS as readonly string[]).includes(input.ext)) return null;
    const check = verifySignedMedia(deps.media, input);
    if (!check.ok) {
      log(`signed media refused: ${check.reason}`);
      return null;
    }
    const row = await deps.db
      .selectFrom('renders as r')
      .innerJoin('render_sets as s', 's.id', 'r.render_set_id')
      .select(['r.storage_key', 'r.mime', 'r.size_bytes', 's.post_id', 's.status'])
      .where('r.id', '=', input.fileId)
      .executeTakeFirst();
    if (!row || row.post_id !== input.postId || row.status !== 'done') return null;
    const ext = input.ext as SignedMediaExt;
    const fits =
      (row.mime === 'video/mp4' && ext === 'mp4') ||
      (row.mime === 'image/png' && (ext === 'png' || ext === 'jpg'));
    if (!fits) return null;
    const stored = await deps.store.get(row.storage_key);
    if (!stored) return null;
    if (ext !== 'jpg') return { body: stored.body, contentType: row.mime, size: stored.size };
    const chunks: Buffer[] = [];
    for await (const chunk of stored.body) chunks.push(chunk as Buffer);
    const jpeg = await sharp(Buffer.concat(chunks))
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toBuffer();
    return { body: jpeg, contentType: 'image/jpeg', size: jpeg.length };
  };
}

/**
 * The keychain's word on the company's own Meta app, read each time a runtime is built: the
 * Connections page saves it there while the app runs, and the local app builds a new runtime
 * on a brand switch from settings read at its start. Without this, an app saved (or removed)
 * on the page would be forgotten (or come back) at the next switch. The environment, when it
 * sets the app, still wins; a keychain that cannot be read changes nothing.
 */
export async function adoptKeychainMetaApp(
  setup: PublishingSetup,
  secrets: SecretStore | UnavailableStore | null | undefined,
): Promise<void> {
  if (setup.metaAppSource === 'environment' || !secrets || isUnavailable(secrets)) return;
  let appId: string | null;
  let appSecret: string | null;
  try {
    [appId, appSecret] = await Promise.all([
      secrets.get('META_APP_ID'),
      secrets.get('META_APP_SECRET'),
    ]);
  } catch {
    return;
  }
  const names: readonly string[] = META_APP_NAMES;
  const rest = setup.missing.filter((name) => !names.includes(name));
  const redirectUri = setup.redirectUri ?? null;
  if (appId && /^\d{5,32}$/.test(appId) && appSecret && redirectUri) {
    setup.meta = { appId, appSecret, redirectUri };
    setup.metaAppSource = 'keychain';
    setup.missing.splice(0, setup.missing.length, ...rest);
  } else if (!appId || !appSecret) {
    setup.meta = null;
    setup.metaAppSource = null;
    setup.missing.splice(0, setup.missing.length, ...META_APP_NAMES, ...rest);
  }
}
