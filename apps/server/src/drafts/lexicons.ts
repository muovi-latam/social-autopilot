import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { REPO_ROOT } from '../config.js';

/**
 * The skill pack's lexicons, read from skills/_lib (the files humanize.py, detect.py and
 * swipe.py read): stock phrasing (slop.json) and hook formulas (hooks.json). No entry is copied
 * into the code; a brand edits the file and both the skills and the server follow.
 */

export const SLOP_FILE = resolve(REPO_ROOT, 'skills', '_lib', 'slop.json');
export const HOOKS_FILE = resolve(REPO_ROOT, 'skills', '_lib', 'hooks.json');

const entrySchema = z.looseObject({
  find: z.string().min(1),
  replace: z.string().default(''),
  lang: z.string().default('any'),
});
const structureSchema = z.looseObject({
  id: z.string(),
  lang: z.string().default('any'),
  regex: z.string(),
  name: z.string(),
  fix: z.string().default(''),
});
const slopFileSchema = z.looseObject({
  words: z.array(entrySchema),
  phrases: z.array(entrySchema),
  structures: z.array(structureSchema),
});
const hooksFileSchema = z.looseObject({
  hooks: z.array(z.looseObject({ id: z.number(), name: z.string(), match: z.string() })),
});

const W = '[\\p{L}\\p{N}_]';

/**
 * A Python `re` pattern from the lexicons as a JavaScript RegExp with the same meaning: leading
 * inline flags become flags, `\U0001F300` becomes `\u{1F300}`, and `\b` and `\w` become their
 * Unicode-aware forms (Python's are; JavaScript's only know ASCII). Null when it does not
 * compile.
 */
export function fromPythonRegex(source: string, extraFlags = ''): RegExp | null {
  let flags = new Set(['u', ...extraFlags]);
  let body = source;
  const inline = /^\(\?([aiLmsux]+)\)/.exec(body);
  if (inline) {
    for (const f of inline[1] ?? '') if (f === 'i' || f === 'm' || f === 's') flags.add(f);
    body = body.slice(inline[0].length);
  }
  let out = '';
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') {
      const next = body[i + 1] ?? '';
      if (next === 'U') {
        out += `\\u{${body.slice(i + 2, i + 10).replace(/^0+/, '')}}`;
        i += 9;
        continue;
      }
      if (next === 'b' && !inClass) {
        out += `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
        i += 1;
        continue;
      }
      if (next === 'w') {
        out += inClass ? '\\p{L}\\p{N}_' : W;
        i += 1;
        continue;
      }
      // Python accepts `\"` and other escaped punctuation; a Unicode-mode RegExp only accepts
      // escaped syntax characters (and `-` in a class).
      const syntax = /[\^$\\.*+?()[\]{}|/]/.test(next) || (inClass && next === '-');
      out += /[\p{L}\p{N}_]/u.test(next) || syntax ? ch + next : next;
      i += 1;
      continue;
    }
    if (ch === '[' && !inClass) inClass = true;
    else if (ch === ']' && inClass) inClass = false;
    out += ch;
  }
  try {
    flags = new Set([...flags].sort());
    return new RegExp(out, [...flags].join(''));
  } catch {
    return null;
  }
}

export interface SlopEntry {
  find: string;
  replace: string;
  lang: string;
  pattern: RegExp;
}
export interface SlopStructure {
  id: string;
  lang: string;
  name: string;
  fix: string;
  pattern: RegExp;
}
export interface Lexicons {
  words: SlopEntry[];
  phrases: SlopEntry[];
  structures: SlopStructure[];
  hooks: { id: number; name: string; pattern: RegExp }[];
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** As humanize.py `_pattern`: the term, not inside a longer word, spaces matching any spacing. */
const termPattern = (find: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escape(find).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}_-])`,
    'giu',
  );

let cached: Lexicons | null = null;

/** The lexicons, read once. Throws when a file is missing or malformed. */
export function loadLexicons(
  files: { slop?: string; hooks?: string } = {},
  options: { fresh?: boolean } = {},
): Lexicons {
  if (cached && !options.fresh && !files.slop && !files.hooks) return cached;
  const slop = slopFileSchema.parse(JSON.parse(readFileSync(files.slop ?? SLOP_FILE, 'utf8')));
  const hooks = hooksFileSchema.parse(JSON.parse(readFileSync(files.hooks ?? HOOKS_FILE, 'utf8')));
  const entry = (e: z.infer<typeof entrySchema>): SlopEntry => ({
    find: e.find,
    replace: e.replace,
    lang: e.lang,
    pattern: termPattern(e.find),
  });
  const lexicons: Lexicons = {
    words: slop.words.map(entry),
    phrases: slop.phrases.map(entry),
    // humanize.py compiles structures with MULTILINE.
    structures: slop.structures.flatMap((s) => {
      const pattern = fromPythonRegex(s.regex, 'gm');
      return pattern ? [{ id: s.id, lang: s.lang, name: s.name, fix: s.fix, pattern }] : [];
    }),
    // swipe.py compiles the formulas with IGNORECASE.
    hooks: hooks.hooks.flatMap((h) => {
      const pattern = fromPythonRegex(h.match, 'i');
      return pattern ? [{ id: h.id, name: h.name, pattern }] : [];
    }),
  };
  if (!files.slop && !files.hooks) cached = lexicons;
  return lexicons;
}
