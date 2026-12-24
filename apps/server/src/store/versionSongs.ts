import type { Kysely, Transaction } from 'kysely';
import type { CatalogSong, VersionSong } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { StoreError, notFound } from './errors.js';

/**
 * The Instagram catalog song of one version of a Reel (issue #46, part B; migration 0012).
 * Only an Instagram video post can have one, and it never changes once a publication of that
 * version is publishing or published: the platform may already hold it.
 */

type Db = Kysely<Database> | Transaction<Database>;

export async function getVersionSong(db: Db, versionId: string): Promise<VersionSong | null> {
  const row = await db
    .selectFrom('version_songs')
    .selectAll()
    .where('post_version_id', '=', versionId)
    .executeTakeFirst();
  if (!row) return null;
  return {
    audioId: row.audio_id,
    title: row.title,
    artist: row.artist,
    durationMs: row.duration_ms,
    chosenBy: row.chosen_by,
    chosenAt: row.chosen_at.toISOString(),
  };
}

/** The version, checked to be one of the brand's Instagram video posts, not yet out. */
async function requireSongVersion(
  trx: Transaction<Database>,
  input: { brandId: string; postId: string; versionId: string },
) {
  const version = await trx
    .selectFrom('post_versions as v')
    .innerJoin('posts as p', 'p.id', 'v.post_id')
    .select(['v.id', 'p.brand_id', 'p.platform', 'p.format', 'p.status'])
    .where('v.id', '=', input.versionId)
    .where('v.post_id', '=', input.postId)
    .forUpdate()
    .executeTakeFirst();
  if (!version || version.brand_id !== input.brandId) {
    throw notFound('version', input.versionId);
  }
  if (version.platform !== 'instagram' || version.format !== 'video') {
    throw new StoreError('invalid', 'a catalog song goes only on an Instagram Reel (a video post)');
  }
  const out = await trx
    .selectFrom('publications')
    .select('status')
    .where('post_version_id', '=', input.versionId)
    .where('status', 'in', ['publishing', 'published'])
    .executeTakeFirst();
  if (out || version.status === 'published') {
    throw new StoreError(
      'conflict',
      'this version is being published or is already published; its song cannot change',
    );
  }
}

export async function setVersionSong(
  db: Kysely<Database>,
  input: { brandId: string; postId: string; versionId: string; song: CatalogSong; by: string },
): Promise<VersionSong> {
  await db.transaction().execute(async (trx) => {
    await requireSongVersion(trx, input);
    const values = {
      audio_id: input.song.audioId,
      title: input.song.title.slice(0, 300) || input.song.audioId,
      artist: input.song.artist?.slice(0, 300) ?? null,
      duration_ms: input.song.durationMs,
      chosen_by: input.by,
    };
    await trx
      .insertInto('version_songs')
      .values({ post_version_id: input.versionId, ...values })
      .onConflict((oc) =>
        oc.column('post_version_id').doUpdateSet({ ...values, chosen_at: new Date() }),
      )
      .execute();
  });
  const saved = await getVersionSong(db, input.versionId);
  if (!saved) throw new StoreError('conflict', 'the song could not be saved');
  return saved;
}

export async function removeVersionSong(
  db: Kysely<Database>,
  input: { brandId: string; postId: string; versionId: string },
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await requireSongVersion(trx, input);
    const result = await trx
      .deleteFrom('version_songs')
      .where('post_version_id', '=', input.versionId)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  });
}
