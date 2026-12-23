import type { PostContent } from './records.js';

/**
 * A word-level diff between two versions of a post, field by field, for showing a proposal
 * against the current version (issue #11). Pure; used by the web app.
 */

export interface DiffPart {
  op: 'same' | 'add' | 'del';
  text: string;
}

export interface FieldDiff {
  /** `Text`, `Title`, `Post 2`, `Slide 3 headline`, `Overlay: headline`, `Beat 1`… */
  label: string;
  parts: DiffPart[];
  changed: boolean;
}

/** Above this many token pairs the diff gives up on alignment and shows a replacement. */
const MAX_CELLS = 4_000_000;

const tokenize = (text: string) => text.split(/(\s+)/u).filter((t) => t !== '');

function merge(parts: DiffPart[]): DiffPart[] {
  const out: DiffPart[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last && last.op === part.op) last.text += part.text;
    else out.push({ ...part });
  }
  return out;
}

/** The words removed from `before` and added in `after`, by longest common subsequence. */
export function diffWords(before: string, after: string): DiffPart[] {
  if (before === after) return before ? [{ op: 'same', text: before }] : [];
  const a = tokenize(before);
  const b = tokenize(after);
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...(before ? [{ op: 'del' as const, text: before }] : []),
      ...(after ? [{ op: 'add' as const, text: after }] : []),
    ];
  }
  const cols = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * cols + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * cols + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * cols + j] ?? 0, lcs[i * cols + j + 1] ?? 0);
    }
  }
  const parts: DiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      parts.push({ op: 'same', text: a[i] ?? '' });
      i++;
      j++;
    } else if ((lcs[(i + 1) * cols + j] ?? 0) >= (lcs[i * cols + j + 1] ?? 0)) {
      parts.push({ op: 'del', text: a[i++] ?? '' });
    } else {
      parts.push({ op: 'add', text: b[j++] ?? '' });
    }
  }
  while (i < a.length) parts.push({ op: 'del', text: a[i++] ?? '' });
  while (j < b.length) parts.push({ op: 'add', text: b[j++] ?? '' });
  return merge(parts);
}

/** The editable text fields of a version, labelled, in reading order. */
export function contentFields(content: PostContent): { label: string; text: string }[] {
  const fields: { label: string; text: string }[] = [];
  if (content.title !== undefined) fields.push({ label: 'Title', text: content.title });
  if (content.thread && content.thread.length > 1) {
    content.thread.forEach((text, i) => fields.push({ label: `Post ${i + 1}`, text }));
  } else {
    fields.push({ label: 'Text', text: content.text });
  }
  (content.slides ?? []).forEach((slide, i) => {
    fields.push({ label: `Slide ${i + 1} headline`, text: slide.headline });
    fields.push({ label: `Slide ${i + 1} body`, text: slide.body });
  });
  for (const [key, value] of Object.entries(content.overlay ?? {})) {
    fields.push({ label: `Overlay: ${key}`, text: value });
  }
  (content.script ?? []).forEach((beat, i) => {
    fields.push({ label: `Beat ${i + 1}`, text: beat.say });
    if (beat.onScreen) fields.push({ label: `Beat ${i + 1} on screen`, text: beat.onScreen });
  });
  return fields;
}

/** Every field of either version, with its word diff; fields only one side has diff against "". */
export function diffContent(before: PostContent, after: PostContent): FieldDiff[] {
  const a = contentFields(before);
  const b = contentFields(after);
  const labels = [...new Set([...a.map((f) => f.label), ...b.map((f) => f.label)])];
  return labels.map((label) => {
    const from = a.find((f) => f.label === label)?.text ?? '';
    const to = b.find((f) => f.label === label)?.text ?? '';
    return { label, parts: diffWords(from, to), changed: from !== to };
  });
}
