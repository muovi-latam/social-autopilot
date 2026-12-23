import opentype from '@shuding/opentype.js';
import type { Font } from '@shuding/opentype.js';
import { bundledFonts } from './bundled.js';
import type { TextMeasurer } from './text.js';
import type { FontInput } from './types.js';

interface Face {
  family: string;
  weight: number;
  data: Uint8Array;
  font: Font;
}

const parsed = new WeakMap<Uint8Array, Font>();

function parseFont(data: Uint8Array): Font {
  let font = parsed.get(data);
  if (!font) {
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    font = opentype.parse(buffer as ArrayBuffer);
    parsed.set(data, font);
  }
  return font;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Code points that need no glyph: spaces, joiners and variation selectors. */
const INVISIBLE = /^(?:\s|[\u200b-\u200f\u2060]|\p{Variation_Selector})$/u;

/**
 * The fonts of one render: the template's family first, then the fallbacks, in the order Satori
 * receives them. Measures text the way it will be drawn, so line breaks are decided here and
 * Satori never wraps on its own.
 */
export class FontBook implements TextMeasurer {
  readonly family: string;
  /** Set when the template's family was not supplied and Inter replaced it. */
  readonly fallbackFrom: string | null;
  private readonly primary: Face[];
  private readonly others: Face[];

  constructor(templateFamily: string, brandFonts: FontInput[], bundledList: FontInput[]) {
    const toFace = (f: FontInput): Face => ({ ...f, font: parseFont(f.data) });
    const all = [...brandFonts, ...bundledList];
    const wanted = all.filter((f) => f.family === templateFamily);
    this.family = wanted.length > 0 ? templateFamily : 'Inter';
    this.fallbackFrom = wanted.length > 0 ? null : templateFamily;
    this.primary = all.filter((f) => f.family === this.family).map(toFace);
    const seen = new Set(this.primary.map((f) => f.data));
    this.others = all.filter((f) => f.family !== this.family && !seen.has(f.data)).map(toFace);
  }

  private satoriList: ReturnType<FontBook['buildSatoriFonts']> | undefined;

  /**
   * What Satori receives: the primary family first, then every fallback. The same array every
   * time, so Satori parses the fonts once.
   */
  satoriFonts() {
    this.satoriList ??= this.buildSatoriFonts();
    return this.satoriList;
  }

  private buildSatoriFonts() {
    return [...this.primary, ...this.others].map((f) => ({
      name: f.family,
      data: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength),
      weight: f.weight as 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900,
      style: 'normal' as const,
    }));
  }

  /** The primary face closest to `weight`, heavier on a tie (as CSS does above 500). */
  faceFor(weight: number): Face {
    let best = this.primary[0];
    for (const face of this.primary) {
      if (!best) break;
      const d = Math.abs(face.weight - weight);
      const bd = Math.abs(best.weight - weight);
      if (d < bd || (d === bd && face.weight > best.weight)) best = face;
    }
    if (!best) throw new Error(`no font for family "${this.family}"`);
    return best;
  }

  private faceForGrapheme(grapheme: string, weight: number): Face | undefined {
    const first = String.fromCodePoint(grapheme.codePointAt(0) ?? 0);
    const primary = this.faceFor(weight);
    if (primary.font.charToGlyphIndex(first) > 0) return primary;
    return this.others.find((f) => f.font.charToGlyphIndex(first) > 0);
  }

  /** The width of `text` in pixels, with kerning, using the fallback font per character. */
  width(text: string, size: number, weight: number): number {
    let total = 0;
    let run = '';
    let runFace: Face | undefined;
    const flush = () => {
      if (run && runFace) total += runFace.font.getAdvanceWidth(run, size, { kerning: true });
      else if (run) total += run.length * size * 0.6;
      run = '';
    };
    for (const { segment } of graphemes.segment(text)) {
      const face = INVISIBLE.test(segment)
        ? (runFace ?? this.faceFor(weight))
        : this.faceForGrapheme(segment, weight);
      if (face !== runFace) {
        flush();
        runFace = face;
      }
      run += segment;
    }
    flush();
    return total;
  }

  /** Characters of `text` that no font can draw. */
  missing(text: string, weight: number): string {
    const out = new Set<string>();
    for (const { segment } of graphemes.segment(text)) {
      if (INVISIBLE.test(segment)) continue;
      if (!this.faceForGrapheme(segment, weight)) out.add(segment);
    }
    return [...out].join('');
  }
}

const NO_FONTS: FontInput[] = [];
const books = new WeakMap<FontInput[], Map<string, FontBook>>();

/** One FontBook per brand font list and family, so fonts are parsed once per process. */
export async function fontBookFor(templateFamily: string, brandFonts: FontInput[] = NO_FONTS) {
  const bundledList = await bundledFonts();
  let byFamily = books.get(brandFonts);
  if (!byFamily) books.set(brandFonts, (byFamily = new Map()));
  let book = byFamily.get(templateFamily);
  if (!book)
    byFamily.set(templateFamily, (book = new FontBook(templateFamily, brandFonts, bundledList)));
  return book;
}
