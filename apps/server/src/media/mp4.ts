/**
 * The few things the library needs from an MP4 or QuickTime file, read from its boxes with no
 * decoder: duration and picture size, and metadata stripped. Phones write the place a clip was
 * shot (`©xyz`, `com.apple.quicktime.location.ISO6709`), the device and the owner's name into
 * `udta` and `meta` boxes; each of those is turned into a `free` box of the same size with its
 * bytes zeroed, so no offset in the file moves and the video plays as before.
 *
 * The top level must be a clean sequence of known boxes covering the whole file: bytes after
 * the last box, or a box type no video has, are refused (a cheap guard against polyglots,
 * files that are a video and something else at once).
 */

export class Mp4Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Mp4Error';
  }
}

interface Box {
  type: string;
  /** Offset of the box header. */
  start: number;
  /** Offset of the payload. */
  body: number;
  end: number;
}

const TOP_LEVEL = new Set([
  'ftyp',
  'moov',
  'mdat',
  'free',
  'skip',
  'wide',
  'pdin',
  'uuid',
  'meta',
  'moof',
  'mfra',
  'sidx',
  'styp',
  'prft',
  'emsg',
  'pnot',
]);
/** Metadata containers, emptied wherever they appear inside `moov` and its tracks. */
const METADATA = new Set(['udta', 'meta', 'uuid', 'XMP_']);
/** Containers walked into when stripping. */
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);

function children(buf: Buffer, start: number, end: number, strict: boolean): Box[] {
  const boxes: Box[] = [];
  let at = start;
  while (at < end) {
    if (end - at < 8) {
      if (strict) throw new Mp4Error('trailing bytes after the last box');
      break;
    }
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let header = 8;
    if (size === 1) {
      if (end - at < 16) throw new Mp4Error('truncated box header');
      const big = buf.readBigUInt64BE(at + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Mp4Error('box too large');
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - at; // to the end of the enclosing box
    }
    if (size < header || at + size > end) throw new Mp4Error(`box "${type}" overruns its parent`);
    boxes.push({ type, start: at, body: at + header, end: at + size });
    at += size;
  }
  return boxes;
}

export interface Mp4Info {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
}

function readMvhd(buf: Buffer, box: Box): number | null {
  const version = buf[box.body];
  const p = box.body + 4;
  if (version === 1) {
    if (box.end - p < 28) return null;
    const timescale = buf.readUInt32BE(p + 16);
    const duration = Number(buf.readBigUInt64BE(p + 20));
    return timescale > 0 ? duration / timescale : null;
  }
  if (box.end - p < 16) return null;
  const timescale = buf.readUInt32BE(p + 8);
  const duration = buf.readUInt32BE(p + 12);
  return timescale > 0 ? duration / timescale : null;
}

function readTkhdSize(buf: Buffer, box: Box): { width: number; height: number } | null {
  const version = buf[box.body];
  // version 0: 4 (ver/flags) + 20 + 52 = width at +76; version 1: 4 + 32 + 52 = +88
  const at = box.body + (version === 1 ? 88 : 76);
  if (at + 8 > box.end) return null;
  return { width: buf.readUInt32BE(at) / 65536, height: buf.readUInt32BE(at + 4) / 65536 };
}

function handlerOf(buf: Buffer, trak: Box): string | null {
  const mdia = children(buf, trak.body, trak.end, false).find((b) => b.type === 'mdia');
  if (!mdia) return null;
  const hdlr = children(buf, mdia.body, mdia.end, false).find((b) => b.type === 'hdlr');
  if (!hdlr || hdlr.body + 12 > hdlr.end) return null;
  return buf.toString('latin1', hdlr.body + 8, hdlr.body + 12);
}

/** Zeroes every metadata box under `box` (recursively through containers), in place. */
function strip(buf: Buffer, box: Box): number {
  let stripped = 0;
  for (const child of children(buf, box.body, box.end, false)) {
    if (METADATA.has(child.type)) {
      buf.write('free', child.start + 4, 'latin1');
      buf.fill(0, child.body, child.end);
      stripped += 1;
    } else if (CONTAINERS.has(child.type)) {
      stripped += strip(buf, child);
    }
  }
  return stripped;
}

/**
 * Checks the file's structure, reads its duration and size, and returns a copy with every
 * metadata box emptied.
 */
export function processMp4(input: Buffer): { bytes: Buffer; info: Mp4Info; stripped: number } {
  const buf = Buffer.from(input); // never modify the caller's buffer
  const top = children(buf, 0, buf.length, true);
  if (top[0]?.type !== 'ftyp') throw new Mp4Error('the file does not start with an ftyp box');
  for (const box of top) {
    if (!TOP_LEVEL.has(box.type)) throw new Mp4Error(`unexpected top-level box "${box.type}"`);
  }
  const moov = top.filter((b) => b.type === 'moov');
  if (moov.length !== 1) throw new Mp4Error('expected exactly one moov box');
  if (!top.some((b) => b.type === 'mdat')) throw new Mp4Error('no media data (mdat)');
  const movie = moov[0] as Box;

  const info: Mp4Info = { durationSeconds: null, width: null, height: null };
  let hasVideo = false;
  for (const box of children(buf, movie.body, movie.end, true)) {
    if (box.type === 'mvhd') info.durationSeconds = readMvhd(buf, box);
    if (box.type === 'trak' && handlerOf(buf, box) === 'vide') {
      hasVideo = true;
      const tkhd = children(buf, box.body, box.end, false).find((b) => b.type === 'tkhd');
      const size = tkhd ? readTkhdSize(buf, tkhd) : null;
      if (size && info.width === null) {
        info.width = Math.round(size.width);
        info.height = Math.round(size.height);
      }
    }
  }
  if (!hasVideo) throw new Mp4Error('no video track');

  let stripped = 0;
  for (const box of top) {
    if (box.type === 'meta' || box.type === 'uuid') {
      buf.write('free', box.start + 4, 'latin1');
      buf.fill(0, box.body, box.end);
      stripped += 1;
    }
  }
  stripped += strip(buf, movie);
  return { bytes: buf, info, stripped };
}
