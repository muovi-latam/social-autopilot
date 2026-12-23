export interface ImageInfo {
  mime: 'image/png' | 'image/jpeg' | 'image/svg+xml';
  width: number;
  height: number;
}

const u16 = (b: Uint8Array, i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const u32 = (b: Uint8Array, i: number) => ((u16(b, i) << 16) >>> 0) + u16(b, i + 2);

function pngInfo(b: Uint8Array): ImageInfo | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !sig.every((v, i) => b[i] === v)) return null;
  const width = u32(b, 16);
  const height = u32(b, 20);
  return width > 0 && height > 0 ? { mime: 'image/png', width, height } : null;
}

function jpegInfo(b: Uint8Array): ImageInfo | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1] ?? 0;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const length = u16(b, i + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      const height = u16(b, i + 5);
      const width = u16(b, i + 7);
      return width > 0 && height > 0 ? { mime: 'image/jpeg', width, height } : null;
    }
    i += 2 + length;
  }
  return null;
}

const decoder = new TextDecoder('utf-8', { fatal: false });

function svgInfo(b: Uint8Array): ImageInfo | null {
  const text = decoder.decode(b.subarray(0, Math.min(b.length, 4096)));
  const open = /<svg\b[^>]*>/i.exec(text);
  if (!open) return null;
  const tag = open[0];
  const num = (name: string) => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([\\d.]+)(px)?\\s*["']`, 'i').exec(tag);
    return m ? Number(m[1]) : undefined;
  };
  let width = num('width');
  let height = num('height');
  const viewBox =
    /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(tag);
  if ((!width || !height) && viewBox) {
    width = Number(viewBox[1]);
    height = Number(viewBox[2]);
  }
  return width && height ? { mime: 'image/svg+xml', width, height } : null;
}

/** Reads the type and pixel size of a PNG or JPEG (and, for logos, an SVG). */
export function imageInfo(bytes: Uint8Array, allowSvg = false): ImageInfo | null {
  return pngInfo(bytes) ?? jpegInfo(bytes) ?? (allowSvg ? svgInfo(bytes) : null);
}

/**
 * An SVG logo is drawn by resvg, which can load files an `href` points to. Only references
 * inside the document (`#id`) and embedded PNG or JPEG data are accepted.
 */
export function assertSelfContainedSvg(bytes: Uint8Array): void {
  const text = decoder.decode(bytes);
  if (/<\s*(script|foreignObject)\b/i.test(text)) {
    throw new Error('the SVG logo contains a script or foreignObject element');
  }
  const refs = text.matchAll(/(?:xlink:)?href\s*=\s*["']\s*([^"']*)["']/gi);
  for (const [, target = ''] of refs) {
    if (!/^(#|data:image\/(png|jpeg);base64,)/i.test(target)) {
      throw new Error('the SVG logo references something outside itself');
    }
  }
  if (/url\(\s*["']?(?!#)/i.test(text) || /@import/i.test(text)) {
    throw new Error('the SVG logo references something outside itself');
  }
}

export const dataUri = (mime: string, bytes: Uint8Array) =>
  `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Placement {
  /** Position and size of the whole picture, relative to the box's top-left corner. */
  left: number;
  top: number;
  width: number;
  height: number;
  /** Canvas pixels per picture pixel. */
  scale: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Where to draw a picture of `image` size inside `box`.
 * - `cover` fills the box and crops, keeping the focal point (0 to 1) as close to the box's
 *   centre as the edges of the picture allow.
 * - `contain` shows the whole picture, centred, with bands of the background around it.
 */
export function placeImage(
  box: { w: number; h: number },
  image: { width: number; height: number },
  fit: 'cover' | 'contain',
  focal: { x: number; y: number } = { x: 0.5, y: 0.5 },
): Placement {
  const scale =
    fit === 'cover'
      ? Math.max(box.w / image.width, box.h / image.height)
      : Math.min(box.w / image.width, box.h / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  if (fit === 'contain') {
    return { left: (box.w - width) / 2, top: (box.h - height) / 2, width, height, scale };
  }
  const fx = clamp(focal.x, 0, 1);
  const fy = clamp(focal.y, 0, 1);
  const left = clamp(box.w / 2 - fx * width, box.w - width, 0);
  const top = clamp(box.h / 2 - fy * height, box.h - height, 0);
  return { left, top, width, height, scale };
}
