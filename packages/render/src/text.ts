/** Measures a run of text in pixels at a size and weight (the FontBook does it with the fonts). */
export interface TextMeasurer {
  width(text: string, size: number, weight: number): number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Control characters other than the line break; content is plain text and nothing else. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL, '').trim();
}

const RTL_STRONG = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const LTR_STRONG = /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff]/u;

/** True when the first strong character is Hebrew or Arabic. */
export function isRtl(text: string): boolean {
  for (const char of text) {
    if (RTL_STRONG.test(char)) return true;
    if (LTR_STRONG.test(char)) return false;
  }
  return false;
}

/** Greedy line breaking on spaces; a word wider than the line is broken between characters. */
export function wrap(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (measure(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      if (measure(word) <= maxWidth) {
        line = word;
        continue;
      }
      for (const { segment } of graphemes.segment(word)) {
        if (line && measure(line + segment) > maxWidth) {
          lines.push(line);
          line = '';
        }
        line += segment;
      }
    }
    if (line || words.length === 0) lines.push(line);
  }
  // A paragraph break at the very end adds nothing to draw.
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export interface FitSpec {
  size: number;
  minSize: number;
  maxLines: number;
  lineHeight: number;
  weight: number;
  width: number;
  height: number;
}

export interface FitResult {
  size: number;
  lines: string[];
  /** Words that did not fit at the minimum size (the last shown line then ends with "…"). */
  hidden: string;
}

const ELLIPSIS = '…';

/**
 * Shrinks the text from `size` towards `minSize` until it fits both `maxLines` and the box's
 * height. If it still does not fit at the minimum size, keeps the lines that fit, ends the last
 * one with "…" and returns the rest in `hidden`, so the caller reports the overflow.
 */
export function fitText(text: string, spec: FitSpec, book: TextMeasurer): FitResult {
  const linesAt = (size: number) => wrap(text, spec.width, (s) => book.width(s, size, spec.weight));
  const capacity = (size: number) =>
    Math.min(spec.maxLines, Math.floor((spec.height + 0.5) / (size * spec.lineHeight)));

  let size = Math.max(spec.size, spec.minSize);
  for (;;) {
    const lines = linesAt(size);
    if (lines.length <= capacity(size)) return { size: round(size), lines, hidden: '' };
    if (size <= spec.minSize) break;
    size = Math.max(spec.minSize, size - Math.max(1, size * 0.04));
  }

  size = spec.minSize;
  const lines = linesAt(size);
  const keep = Math.max(0, capacity(size));
  const shown = lines.slice(0, keep);
  const hiddenLines = lines.slice(keep);
  if (shown.length > 0) {
    let last = shown[shown.length - 1] ?? '';
    const words = last.split(' ');
    while (
      words.length > 1 &&
      book.width(`${words.join(' ')}${ELLIPSIS}`, size, spec.weight) > spec.width
    ) {
      hiddenLines.unshift(words.pop() ?? '');
    }
    last = `${words.join(' ')}${ELLIPSIS}`;
    shown[shown.length - 1] = last;
  }
  return { size: round(size), lines: shown, hidden: hiddenLines.join(' ').trim() };
}

const round = (n: number) => Math.round(n * 100) / 100;
