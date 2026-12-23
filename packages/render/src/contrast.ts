/** WCAG 2.x relative luminance of an sRGB colour given as 0–255 channels. */
export function luminance(r: number, g: number, b: number): number {
  const channel = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(l1: number, l2: number): number {
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export function parseHex(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #RRGGBB colour: ${hex}`);
  return [parseInt(m[1] ?? '0', 16), parseInt(m[2] ?? '0', 16), parseInt(m[3] ?? '0', 16)];
}

export const hexContrast = (a: string, b: string) =>
  contrastRatio(luminance(...parseHex(a)), luminance(...parseHex(b)));

/** The width in points of the phone the text size is judged on (an iPhone 15/16). */
export const PHONE_WIDTH_PT = 390;

/**
 * WCAG "large text" is at least 18 pt (24 CSS px), or 14 pt (18.66 px) bold. A social image is
 * shown scaled down to the phone's width, so the size is judged as displayed there.
 */
export function isLargeText(fontSizePx: number, weight: number, canvasWidth: number): boolean {
  const shown = fontSizePx * (PHONE_WIDTH_PT / canvasWidth);
  return shown >= 24 || (weight >= 700 && shown >= 18.66);
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The contrast between `textHex` and the pixels behind the given rectangles of an RGBA image
 * rendered without the text: the 5th percentile, so 95 % of the area reaches at least this.
 * Transparent pixels count as `fallbackHex`.
 */
export function contrastBehind(
  pixels: Uint8Array,
  width: number,
  height: number,
  rects: Rect[],
  textHex: string,
  fallbackHex: string,
): number {
  const text = luminance(...parseHex(textHex));
  const [fr, fg, fb] = parseHex(fallbackHex);
  const ratios: number[] = [];
  const step = Math.max(1, Math.round(Math.sqrt(rects.reduce((a, r) => a + r.w * r.h, 0) / 20000)));
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(width, Math.ceil(rect.x + rect.w));
    const y1 = Math.min(height, Math.ceil(rect.y + rect.h));
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const i = (y * width + x) * 4;
        const a = (pixels[i + 3] ?? 0) / 255;
        const r = (pixels[i] ?? 0) * a + fr * (1 - a);
        const g = (pixels[i + 1] ?? 0) * a + fg * (1 - a);
        const b = (pixels[i + 2] ?? 0) * a + fb * (1 - a);
        ratios.push(contrastRatio(text, luminance(r, g, b)));
      }
    }
  }
  if (ratios.length === 0) return contrastRatio(text, luminance(fr, fg, fb));
  ratios.sort((p, q) => p - q);
  return ratios[Math.floor(ratios.length * 0.05)] ?? ratios[0] ?? 1;
}
