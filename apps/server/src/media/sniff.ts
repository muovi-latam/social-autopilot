/**
 * What an upload really is, from its first bytes: the file name and the declared content type
 * are never trusted. Only the formats the library accepts are recognised; anything else
 * (GIF, SVG, AVIF, HTML, PDF, a renamed text file…) is `null`.
 */
export type SniffedType =
  | { kind: 'image'; format: 'jpeg' | 'png' | 'webp' | 'heic' }
  | { kind: 'video'; format: 'mp4' | 'mov' };

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/** ISO-BMFF major brands of HEIC/HEIF still images (HEVC-coded). */
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);
/** Major brands of MP4 video. */
const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'mmp4',
  'dash',
  'MSNV',
  'f4v ',
]);

export function sniff(bytes: Uint8Array): SniffedType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: 'image', format: 'jpeg' };
  }
  if (
    bytes[0] === 0x89 &&
    ascii(bytes, 1, 4) === 'PNG' &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { kind: 'image', format: 'png' };
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
    return { kind: 'image', format: 'webp' };
  }
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    // A HEIF with an `avif` major brand is AV1, not accepted; `mif1` with heic compatible
    // brands is checked again when decoding.
    if (HEIC_BRANDS.has(brand)) return { kind: 'image', format: 'heic' };
    if (brand === 'qt  ') return { kind: 'video', format: 'mov' };
    if (MP4_BRANDS.has(brand)) return { kind: 'video', format: 'mp4' };
  }
  return null;
}
