import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed, expiring media URLs (issue #12). Meta's APIs fetch every picture and video from a
 * public URL ("hosted on a publicly accessible server at the time of the attempt",
 * https://developers.facebook.com/docs/instagram-platform/content-publishing, checked
 * 2026-12-23), so the server serves the rendered files of a post at
 * `<PUBLIC_BASE_URL>/public/renders/<file id>.<ext>?post=<post id>&exp=<unix seconds>&sig=<hmac>`.
 *
 * - The signature is HMAC-SHA256 (MEDIA_URL_SECRET) over the file, the extension, the post and
 *   the expiry, so it cannot be moved to another file, another format or another post, and its
 *   expiry cannot be extended. It is compared in constant time.
 * - The file id is a random UUID and the signature 256 bits: the URLs are unguessable.
 * - A URL works for PUBLIC_MEDIA_URL_TTL_SECONDS (one hour by default) and only while the file
 *   belongs to a render of that post (checked by the route).
 * - `jpg` serves an image converted to JPEG (Instagram accepts JPEG only for images:
 *   https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media,
 *   checked 2026-12-23); `png` and `mp4` serve the stored file as it is.
 */

export const SIGNED_MEDIA_EXTENSIONS = ['png', 'jpg', 'mp4'] as const;
export type SignedMediaExt = (typeof SIGNED_MEDIA_EXTENSIONS)[number];

export interface SignedMediaConfig {
  baseUrl: string;
  secret: string;
  ttlSeconds: number;
}

const sign = (secret: string, fileId: string, ext: string, postId: string, exp: number) =>
  createHmac('sha256', secret)
    .update(`v1\n${fileId}.${ext}\n${postId}\n${exp}`)
    .digest('base64url');

export function signedMediaUrl(
  config: SignedMediaConfig,
  input: { fileId: string; ext: SignedMediaExt; postId: string; now?: Date },
): string {
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const exp = now + config.ttlSeconds;
  const sig = sign(config.secret, input.fileId, input.ext, input.postId, exp);
  const base = config.baseUrl.replace(/\/+$/, '');
  const query = new URLSearchParams({ post: input.postId, exp: String(exp), sig });
  return `${base}/public/renders/${input.fileId}.${input.ext}?${query}`;
}

export type SignatureCheck =
  { ok: true } | { ok: false; reason: 'malformed' | 'expired' | 'too_long' | 'bad_signature' };

/** Checks a signed URL's parts. `ttlSeconds` bounds how far in the future `exp` may be. */
export function verifySignedMedia(
  config: Pick<SignedMediaConfig, 'secret' | 'ttlSeconds'>,
  input: { fileId: string; ext: string; postId: string; exp: string; sig: string; now?: Date },
): SignatureCheck {
  if (!/^\d{1,12}$/.test(input.exp) || !/^[A-Za-z0-9_-]{43}$/.test(input.sig)) {
    return { ok: false, reason: 'malformed' };
  }
  const exp = Number(input.exp);
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const expected = Buffer.from(sign(config.secret, input.fileId, input.ext, input.postId, exp));
  const given = Buffer.from(input.sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'bad_signature' };
  }
  if (exp <= now) return { ok: false, reason: 'expired' };
  if (exp - now > config.ttlSeconds + 60) return { ok: false, reason: 'too_long' };
  return { ok: true };
}
