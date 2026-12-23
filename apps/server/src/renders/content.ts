import type { MediaPlan, PostContent, RenderSlot, Template } from '@social-autopilot/core';
import { estimateBeatSeconds } from '@social-autopilot/render';

/**
 * What the renderer draws from a version's content: the words on the picture, the script of a
 * video, and which picture goes where. Pure functions.
 */

/** The text without the hashtag line(s) the drafter appends, and without the thread markers. */
function bodyText(content: PostContent): string {
  const text = content.thread?.[0] ?? content.text;
  return text
    .split('\n')
    .filter((line) => !/^\s*(#\S+\s*)+$/u.test(line) && line.trim() !== '---')
    .join('\n')
    .trim();
}

const SENTENCE = /[^.!?\n]+[.!?]*/gu;

function sentences(text: string): string[] {
  return (text.match(SENTENCE) ?? []).map((s) => s.trim()).filter(Boolean);
}

/**
 * The words for an image template's text slots: the version's `overlay` when the drafter wrote
 * one; for an older version without it, the first sentence goes in the first slot (the
 * renderer reports it if it does not fit, it is never cut silently).
 */
export function overlayText(content: PostContent, template: Template): Record<string, string> {
  const ids = new Set(template.text_slots.map((s) => s.id));
  const given = Object.entries(content.overlay ?? {}).filter(
    ([id, text]) => ids.has(id) && text.trim(),
  );
  if (given.length > 0) return Object.fromEntries(given);
  const first = template.text_slots[0];
  const line = sentences(bodyText(content))[0];
  return first && line ? { [first.id]: line } : {};
}

/** At most this many beats are made from the text of a version without a script. */
const MAX_DERIVED_BEATS = 6;

export interface Beat {
  text: string;
  onScreen?: string;
}

/**
 * A video's beats: the version's script, or, for a version without one, one beat per sentence
 * of its text. The template's first text slot (the hook) is the first beat's card when the
 * script gives none.
 */
export function videoBeats(content: PostContent, template: Template): Beat[] {
  const hook = content.overlay?.[template.text_slots[0]?.id ?? ''];
  const script = (content.script ?? []).filter((b) => b.say.trim());
  const beats: Beat[] =
    script.length > 0
      ? script.map((b) => ({
          text: b.say.trim(),
          ...(b.onScreen?.trim() ? { onScreen: b.onScreen.trim() } : {}),
        }))
      : sentences(bodyText(content))
          .slice(0, MAX_DERIVED_BEATS)
          .map((text) => ({ text }));
  const first = beats[0];
  if (first && !first.onScreen && hook?.trim()) first.onScreen = hook.trim();
  return beats;
}

/** Seconds of video asked from a provider for a beat: its spoken length, within 4 to 8 s. */
export const clipSeconds = (beat: Beat | undefined) =>
  Math.min(8, Math.max(4, Math.ceil(estimateBeatSeconds(beat?.text ?? ''))));

const SLIDE = /^(slide-\d+|cover)$/;
const BEAT = /^(?:beat|shot|clip|scene)-(\d+)$/;

/**
 * The renderer's key for each slot of the plan, by slot index: the slot's own name when the
 * renderer knows it (`slide-N`, `cover`, `beat-N`), otherwise the next free one in order.
 * Image templates take the slot's name as given (the renderer maps it to its single picture).
 */
export function slotKeys(
  plan: MediaPlan,
  format: Template['format'],
  count: number,
): Map<number, string> {
  const keys = new Map<number, string>();
  const used = new Set<string>();
  const visual = plan.slots
    .map((slot, index) => ({ slot, index }))
    .filter(({ slot }) => slot.source !== 'none');
  if (format === 'image') {
    for (const { slot, index } of visual) keys.set(index, slot.slot);
    return keys;
  }
  const named = (name: string) => {
    if (format === 'carousel')
      return SLIDE.test(name) ? (name === 'cover' ? 'slide-1' : name) : null;
    const match = BEAT.exec(name);
    return match ? `beat-${match[1]}` : null;
  };
  const prefix = format === 'carousel' ? 'slide' : 'beat';
  for (const { slot, index } of visual) {
    const key = named(slot.slot);
    if (key && !used.has(key)) {
      keys.set(index, key);
      used.add(key);
    }
  }
  let next = 1;
  for (const { index } of visual) {
    if (keys.has(index)) continue;
    while (used.has(`${prefix}-${next}`)) next++;
    if (next > count) break;
    keys.set(index, `${prefix}-${next}`);
    used.add(`${prefix}-${next}`);
  }
  return keys;
}

/**
 * The media plan handed to the renderer: one entry per picture it should expect, under its key.
 * Every slot is marked `library` (a picture is expected; its absence is reported), so the AI
 * badge depends only on what was really drawn: the pictures flagged `aiGenerated`. A slot that
 * stayed unresolved is reported missing, never drawn as AI.
 */
export function rendererPlan(
  plan: MediaPlan,
  slots: readonly RenderSlot[],
  keys: Map<number, string>,
): MediaPlan {
  return {
    templateId: plan.templateId,
    slots: slots
      .filter((s) => s.status !== 'none' && keys.has(s.slotIndex))
      .map((s) => ({
        slot: keys.get(s.slotIndex) ?? s.slot,
        source: 'library' as const,
        query: null,
        prompt: null,
        alt: null,
      })),
  };
}

/**
 * Whether the renderer's "picture missing" for `label` is the picture of the slot drawn under
 * `key`: the same missing picture, reported twice. The renderer labels a missing picture by
 * where it draws it (packages/render: an image template by its picture id, a carousel slide as
 * `slide-N`, or `slide-N-<id>` when the template has several pictures, a video beat as
 * `beat N image`); `key` is the slot's key from `slotKeys`.
 */
export function sameMissingPicture(
  label: string,
  key: string,
  template: Pick<Template, 'format' | 'layout'>,
): boolean {
  const pictures = template.layout?.images.map((i) => i.id) ?? [];
  const ids = pictures.length > 0 ? pictures : ['image'];
  if (template.format === 'carousel') {
    // The plan fills a slide's first picture only.
    return ids.length === 1 ? label === key : label === `${key}-${ids[0]}`;
  }
  if (template.format === 'video') {
    const beat = /^beat-(\d+)$/.exec(key);
    return beat !== null && label === `beat ${beat[1]} image`;
  }
  // Image: a slot with another name than the layout's single picture means that picture.
  const id = ids.includes(key) ? key : ids.length === 1 ? ids[0] : undefined;
  return id !== undefined && label === id;
}

const RATIOS = ['1:1', '4:5', '5:4', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9'];

/**
 * The common aspect ratio closest to a size (`4:5` for 1080×1350, `9:16` for 1080×1920): what a
 * provider is asked for. The renderer crops the result to the exact size.
 */
export function aspectRatio(width: number, height: number): string {
  const target = Math.log(width / height);
  let best = '1:1';
  let distance = Infinity;
  for (const ratio of RATIOS) {
    const [w, h] = ratio.split(':').map(Number) as [number, number];
    const d = Math.abs(Math.log(w / h) - target);
    if (d < distance) {
      best = ratio;
      distance = d;
    }
  }
  return best;
}
