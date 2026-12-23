import type { Readable } from 'node:stream';

/**
 * Where the library's files live. Keys are relative paths made of lower-case letters, digits,
 * `-`, `_` and `.`, separated by `/` (see `assertKey`); the library writes
 * `<brand id>/<sha256>.<ext>` and `<brand id>/thumbs/<sha256>.webp`, so a file's key is its
 * content address. Two implementations: the local file system (default) and S3-compatible
 * object storage.
 */
export interface MediaStore {
  readonly kind: 'local' | 's3';
  /** Stores the bytes under `key`. Writing the same key twice keeps one copy. */
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /**
   * The file, or null when there is none. With `range`, only those bytes (for video seeking);
   * `size` is always the whole file's size.
   */
  get(key: string, range?: { start: number; end?: number }): Promise<StoredFile | null>;
  /** Removes the file; a missing file is not an error. */
  delete(key: string): Promise<void>;
  /**
   * A URL the file can be fetched from without going through this API (a presigned S3 URL,
   * for publishing to platforms that fetch media themselves), or null when the store has none
   * (local files are served by `GET /media/:id/file`).
   */
  url(key: string, expiresSeconds?: number): Promise<string | null>;
}

export interface StoredFile {
  body: Readable;
  /** The whole file's size, when known. */
  size: number | null;
  /** The bytes in `body` when a range was asked for and honoured (inclusive). */
  range?: { start: number; end: number };
}

export class MediaStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaStoreError';
  }
}

const SEGMENT = /^[a-z0-9_-][a-z0-9._-]{0,127}$/;

/** Refuses any key that is not a plain relative path: no `..`, no absolute paths, no `\`. */
export function assertKey(key: string): string {
  const segments = key.split('/');
  if (
    key.length === 0 ||
    key.length > 512 ||
    segments.some((s) => !SEGMENT.test(s) || s === '.' || s === '..' || /^\.+$/.test(s))
  ) {
    throw new MediaStoreError(`invalid media key "${key}"`);
  }
  return key;
}
