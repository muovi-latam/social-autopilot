import type { Kysely } from 'kysely';
import type { VersionSong } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import {
  StoreError,
  getVersionSong,
  notFound,
  removeVersionSong,
  setVersionSong,
} from '../store/index.js';
import type { Connections } from './connections.js';

/**
 * The Instagram catalog song of a Reel's version (issue #46, part B). The browser sends only
 * the song's id; what is stored (title, artist, length) is what Meta says about that id, read
 * with the login's user token, never text the browser sent.
 */
export interface VersionSongs {
  get(postId: string, versionId: string): Promise<VersionSong | null>;
  set(postId: string, versionId: string, audioId: string, by: string): Promise<VersionSong>;
  remove(postId: string, versionId: string, by: string): Promise<void>;
}

export function createVersionSongs(deps: {
  db: Kysely<Database>;
  brandId: string;
  connections: Pick<Connections, 'readSong'>;
  log?: (message: string) => void;
}): VersionSongs {
  const { db, brandId } = deps;
  const log = deps.log ?? (() => undefined);
  return {
    async get(postId, versionId) {
      const version = await db
        .selectFrom('post_versions as v')
        .innerJoin('posts as p', 'p.id', 'v.post_id')
        .select(['v.id', 'p.brand_id'])
        .where('v.id', '=', versionId)
        .where('v.post_id', '=', postId)
        .executeTakeFirst();
      if (!version || version.brand_id !== brandId) throw notFound('version', versionId);
      return getVersionSong(db, versionId);
    },
    async set(postId, versionId, audioId, by) {
      const song = await deps.connections.readSong(audioId);
      if (!song) {
        throw new StoreError('invalid', 'Meta does not know this song (or no longer offers it)');
      }
      const saved = await setVersionSong(db, { brandId, postId, versionId, song, by });
      log(`songs: catalog song ${song.audioId} chosen for version ${versionId} by ${by}`);
      return saved;
    },
    async remove(postId, versionId, by) {
      await removeVersionSong(db, { brandId, postId, versionId });
      log(`songs: catalog song removed from version ${versionId} by ${by}`);
    },
  };
}
