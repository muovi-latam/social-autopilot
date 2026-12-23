import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';
import { StoreError, notFound } from './errors.js';

/**
 * One-time links that open a post in the dashboard for a person to approve (issue #45,
 * migration 0010). The token is 32 random bytes; only its SHA-256 is stored. A link is bound to
 * one version: redeeming it after the post got a new version is refused, so a person never
 * approves something other than what the link was made for without seeing it is newer.
 */

type Db = Kysely<Database>;

export const DEFAULT_APPROVAL_LINK_MINUTES = 60;

const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export interface CreatedApprovalLink {
  token: string;
  postId: string;
  postVersionId: string;
  versionNumber: number;
  expiresAt: string;
}

/** A link for the latest version of a post that is not published. */
export async function createApprovalLink(
  db: Db,
  input: { brandId: string; postId: string; createdBy: string; ttlMinutes: number; now?: Date },
): Promise<CreatedApprovalLink> {
  const post = await db
    .selectFrom('posts')
    .select(['id', 'brand_id', 'status'])
    .where('id', '=', input.postId)
    .executeTakeFirst();
  if (!post || post.brand_id !== input.brandId) throw notFound('post', input.postId);
  if (post.status === 'published') {
    throw new StoreError('conflict', `post ${post.id} is already published`);
  }
  const latest = await db
    .selectFrom('post_versions')
    .select(['id', 'version_number'])
    .where('post_id', '=', post.id)
    .orderBy('version_number', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!latest) throw new StoreError('invalid', `post ${post.id} has no version`);
  if (!(input.ttlMinutes > 0 && input.ttlMinutes <= 7 * 24 * 60)) {
    throw new StoreError('invalid', 'the link lifetime must be between 1 minute and 7 days');
  }
  const token = randomBytes(32).toString('base64url');
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);
  await db
    .insertInto('approval_links')
    .values({
      brand_id: input.brandId,
      post_id: post.id,
      post_version_id: latest.id,
      token_hash: hashToken(token),
      created_by: input.createdBy,
      created_at: now,
      expires_at: expiresAt,
    })
    .execute();
  return {
    token,
    postId: post.id,
    postVersionId: latest.id,
    versionNumber: latest.version_number,
    expiresAt: expiresAt.toISOString(),
  };
}

export interface RedeemedApprovalLink {
  postId: string;
  postVersionId: string;
  versionNumber: number;
}

/**
 * Uses a link: once, before it expires, while its version is still the post's latest and the
 * post is not published. Anything else is refused with a reason a person can act on.
 */
export async function redeemApprovalLink(
  db: Db,
  input: { brandId: string; token: string; now?: Date },
): Promise<RedeemedApprovalLink> {
  const invalid = new StoreError('invalid', 'this approval link is not valid');
  if (!TOKEN_FORMAT.test(input.token)) throw invalid;
  const now = input.now ?? new Date();
  return db.transaction().execute(async (trx) => {
    const link = await trx
      .selectFrom('approval_links')
      .selectAll()
      .where('token_hash', '=', hashToken(input.token))
      .forUpdate()
      .executeTakeFirst();
    if (!link || link.brand_id !== input.brandId) throw invalid;
    if (link.used_at) {
      throw new StoreError(
        'conflict',
        'this approval link was already used; open the post from the Calendar, or ask for a new link',
      );
    }
    if (link.expires_at.getTime() <= now.getTime()) {
      throw new StoreError('conflict', 'this approval link has expired; ask for a new link');
    }
    const post = await trx
      .selectFrom('posts')
      .select(['status'])
      .where('id', '=', link.post_id)
      .executeTakeFirstOrThrow();
    const latest = await trx
      .selectFrom('post_versions')
      .select(['id', 'version_number'])
      .where('post_id', '=', link.post_id)
      .orderBy('version_number', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    if (post.status === 'published') {
      throw new StoreError('conflict', 'this post is already published');
    }
    if (latest.id !== link.post_version_id) {
      throw new StoreError(
        'conflict',
        `the post changed since this link was made (it is at version ${latest.version_number}); ask for a new link`,
      );
    }
    await trx
      .updateTable('approval_links')
      .set({ used_at: now })
      .where('id', '=', link.id)
      .execute();
    return {
      postId: link.post_id,
      postVersionId: link.post_version_id,
      versionNumber: latest.version_number,
    };
  });
}
