import { readFile } from 'node:fs/promises';
import type { FontInput } from './types.js';

/**
 * Fonts shipped with the package (all SIL Open Font License 1.1, licences next to the files):
 * Inter for Latin, Greek and Cyrillic text, Noto Emoji (monochrome) and Noto Sans Hebrew as
 * fallbacks. Nothing is read from the system, so a render is the same on every machine.
 */
const BUNDLED: ReadonlyArray<{ file: string; family: string; weight: number }> = [
  { file: 'Inter-Regular.ttf', family: 'Inter', weight: 400 },
  { file: 'Inter-Medium.ttf', family: 'Inter', weight: 500 },
  { file: 'Inter-SemiBold.ttf', family: 'Inter', weight: 600 },
  { file: 'Inter-ExtraBold.ttf', family: 'Inter', weight: 800 },
  { file: 'NotoEmoji-Regular.ttf', family: 'Noto Emoji', weight: 400 },
  { file: 'NotoSansHebrew-Regular.ttf', family: 'Noto Sans Hebrew', weight: 400 },
];

const FONT_DIR = new URL('../fonts/', import.meta.url);

let bundled: Promise<FontInput[]> | undefined;

/** The bundled fonts, read once per process. */
export function bundledFonts(): Promise<FontInput[]> {
  bundled ??= Promise.all(
    BUNDLED.map(async ({ file, family, weight }) => ({
      family,
      weight,
      data: new Uint8Array(await readFile(new URL(file, FONT_DIR))),
    })),
  );
  return bundled;
}
