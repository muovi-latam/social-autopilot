import { randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { MediaStore, StoredFile } from './store.js';
import { MediaStoreError, assertKey } from './store.js';

/**
 * The library on the local file system, under `MEDIA_DIR` (a Docker volume in
 * docker-compose.yml). Every key is checked (`assertKey`), resolved under the root and checked
 * again after resolving, and symbolic links are never followed out: a file is opened only when
 * its real path is still under the real root. Writes go to a temporary file and are renamed
 * into place, so a reader never sees half a file.
 */
export function createLocalMediaStore(root: string): MediaStore {
  if (!isAbsolute(root)) throw new MediaStoreError(`MEDIA_DIR must be absolute: ${root}`);
  const base = resolve(root);

  const inside = (path: string, parent: string) => {
    const rel = relative(parent, path);
    return (
      rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
    );
  };

  const pathOf = (key: string) => {
    const path = resolve(base, assertKey(key));
    if (!inside(path, base)) throw new MediaStoreError(`media key escapes the store: "${key}"`);
    return path;
  };

  /** The real path of an existing file, refused when a link leads it out of the root. */
  const realInside = async (path: string): Promise<string | null> => {
    let real: string;
    try {
      real = await fs.realpath(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const realBase = await fs.realpath(base).catch(() => base);
    if (!inside(real, realBase)) throw new MediaStoreError('media file resolves outside the store');
    return real;
  };

  return {
    kind: 'local',
    async put(key, body) {
      const path = pathOf(key);
      if (await realInside(path)) return; // content-addressed: same key, same bytes
      await fs.mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, body, { flag: 'wx', mode: 0o640 });
      try {
        await fs.rename(tmp, path);
      } catch (error) {
        await fs.rm(tmp, { force: true });
        throw error;
      }
    },
    async get(key, range): Promise<StoredFile | null> {
      const real = await realInside(pathOf(key));
      if (!real) return null;
      const stat = await fs.stat(real);
      if (!stat.isFile()) return null; // never a directory listing
      if (range && stat.size > 0 && range.start < stat.size) {
        const end = Math.min(range.end ?? stat.size - 1, stat.size - 1);
        if (end >= range.start) {
          return {
            body: createReadStream(real, { start: range.start, end }),
            size: stat.size,
            range: { start: range.start, end },
          };
        }
      }
      return { body: createReadStream(real), size: stat.size };
    },
    async delete(key) {
      const real = await realInside(pathOf(key));
      if (real) await fs.rm(real, { force: true });
    },
    async url() {
      return null;
    },
  };
}
