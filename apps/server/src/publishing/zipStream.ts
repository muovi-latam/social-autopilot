import { Readable } from 'node:stream';
import { crc32Update, isSafeEntryName } from './zip.js';

/**
 * A streamed zip (issue #46, "Download all for this week"): the same stored, fixed-date format
 * as zip.ts, written as it goes, so a week of videos never sits in memory. Each file is read
 * twice: once for its CRC and size (the local header comes first and needs them; a trailing
 * data descriptor would avoid that, but some unzip tools read stored entries with one badly),
 * then for its bytes, which must match the first read or the stream fails.
 *
 * Paths may have folders, `/` separated, each part a safe name (zip.ts) that is not a name
 * Windows reserves (CON, NUL, COM1…), so the archive unzips the same on Windows, macOS and
 * Linux and never outside its folder.
 */

export interface StreamEntry {
  /** `2026-01-13-tue/1830-instagram-reel-1a2b3c4d/text.txt` */
  name: string;
  /** The bytes, or a way to read them (called twice). */
  data?: Uint8Array;
  open?: () => Promise<Readable>;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** Windows' classic path limit is 260 for the whole path; leave room for the folder. */
export const MAX_ENTRY_PATH = 180;

export function isSafeEntryPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_ENTRY_PATH) return false;
  const parts = path.split('/');
  return parts.every(
    (part) => isSafeEntryName(part) && !WINDOWS_RESERVED.test(part) && !/[. ]$/.test(part),
  );
}

const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const MAX = 0xffffffff;

async function* chunksOf(entry: StreamEntry): AsyncGenerator<Buffer> {
  if (entry.data) {
    yield Buffer.from(entry.data);
    return;
  }
  if (!entry.open) throw new Error(`zip entry ${entry.name} has no data`);
  const stream = await entry.open();
  for await (const chunk of stream) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
  }
}

async function measure(entry: StreamEntry): Promise<{ crc: number; size: number }> {
  let crc = 0xffffffff;
  let size = 0;
  for await (const chunk of chunksOf(entry)) {
    crc = crc32Update(crc, chunk);
    size += chunk.length;
    if (size >= MAX) throw new Error(`${entry.name} is too large for a zip`);
  }
  return { crc: (crc ^ 0xffffffff) >>> 0, size };
}

function localHeader(name: Buffer, crc: number, size: number): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0, 6);
  h.writeUInt16LE(0, 8);
  h.writeUInt16LE(0, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(name.length, 26);
  h.writeUInt16LE(0, 28);
  return h;
}

function centralHeader(name: Buffer, crc: number, size: number, offset: number): Buffer {
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(20, 4);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(0, 8);
  c.writeUInt16LE(0, 10);
  c.writeUInt16LE(0, 12);
  c.writeUInt16LE(DOS_DATE, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(size, 20);
  c.writeUInt32LE(size, 24);
  c.writeUInt16LE(name.length, 28);
  c.writeUInt32LE(offset, 42);
  return c;
}

/** Checks every path first (throws), then returns the zip as a stream. */
export function zipStream(entries: readonly StreamEntry[]): Readable {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isSafeEntryPath(entry.name)) throw new Error(`unsafe path in zip: ${entry.name}`);
    if (seen.has(entry.name.toLowerCase())) {
      // Case-insensitive file systems (Windows, macOS) would merge them.
      throw new Error(`duplicate path in zip: ${entry.name}`);
    }
    seen.add(entry.name.toLowerCase());
  }
  async function* generate(): AsyncGenerator<Buffer> {
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'ascii');
      const { crc, size } = await measure(entry);
      if (offset >= MAX || offset + 30 + name.length + size >= MAX) {
        throw new Error('the week is too large for one zip: download the posts one by one');
      }
      yield localHeader(name, crc, size);
      yield name;
      let written = 0;
      let check = 0xffffffff;
      for await (const chunk of chunksOf(entry)) {
        written += chunk.length;
        check = crc32Update(check, chunk);
        if (written > size) throw new Error(`${entry.name} changed while it was zipped`);
        yield chunk;
      }
      if (written !== size || (check ^ 0xffffffff) >>> 0 !== crc) {
        throw new Error(`${entry.name} changed while it was zipped`);
      }
      centrals.push(centralHeader(name, crc, size, offset), name);
      offset += 30 + name.length + size;
    }
    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    yield* centrals;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    yield end;
  }
  return Readable.from(generate(), { objectMode: false });
}
