import type { Readable } from 'node:stream';
import type { Kysely } from 'kysely';
import sharp from 'sharp';
import type { Config } from '../config.js';
import type { Database } from '../db/types.js';
import type { MediaStore } from '../media/store.js';
import type { PublishingSetup } from './connections.js';
import type { SignedMediaConfig, SignedMediaExt } from './signedMedia.js';
import { SIGNED_MEDIA_EXTENSIONS, verifySignedMedia } from './signedMedia.js';
import { createTokenCipher } from './tokenCrypto.js';

/**
 * What the API mode needs from the environment, read once at start. Without
 * TOKEN_ENCRYPTION_KEY, the Meta app (META_APP_ID, META_APP_SECRET, META_REDIRECT_URI) and the
 * public media URLs (PUBLIC_BASE_URL, MEDIA_URL_SECRET), the API mode stays off: it cannot be
 * turned on from the Connections page, and the publishing sweep does nothing. Manual mode works
 * without any of them.
 */
export function publishingSetupFromConfig(
  config: Config,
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
  return { cipher, meta, publicMedia: media !== null, missing, media };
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
