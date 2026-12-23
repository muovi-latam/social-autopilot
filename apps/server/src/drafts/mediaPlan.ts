import type { Kysely } from 'kysely';
import type {
  DraftCheck,
  MediaItem,
  MediaPlan,
  MediaSlotPlan,
  PostContent,
  PostFormat,
} from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import { getMediaItem, listMedia, searchLibrary } from '../store/index.js';
import type { LibraryEntry } from './prompt.js';

/**
 * Real photos first (issue #27): after a draft is written and before its version is stored,
 * each `library` slot of its media plan gets the best usable item of the brand's library
 * (`resolved` on the slot). Versions are immutable, so the choice is part of the version's
 * content; the media_usages index is derived from it by a database trigger (migration 0005).
 *
 * - A `library` slot with no match stays unresolved and is flagged `no_library_match`.
 * - A `generate` slot is left for the generation step; when the library has a strong match,
 *   the item is suggested in the checks (`library_suggestion`), never swapped in silently.
 * - A slot a person filled by hand (a swap) keeps its item on later redrafts while the item
 *   can still be used.
 */

/** Below this score a library item is not used for a slot. */
export const LIBRARY_MIN_SCORE = 0.25;
/** From this score a library item is suggested instead of generating. */
export const STRONG_MATCH_SCORE = 0.75;

export const DRAFTER_CHOICE = 'drafter';

export interface ResolveMediaInput {
  brandId: string;
  /** The topic drafted: its other platforms may use the same item. */
  topicId: string | null;
  format: PostFormat;
  content: PostContent;
  /** The plan of the version this one replaces: items people picked are kept. */
  previous?: MediaPlan | undefined;
  reuseDays?: number;
  now?: Date;
}

/** Images only, except in a video post, where a still or a clip both work. */
export const slotKindFor = (format: PostFormat) => (format === 'video' ? undefined : 'image');

const resolution = (item: MediaItem, score: number | null, chosenBy: string) => ({
  mediaId: item.id,
  kind: item.kind,
  source: item.source,
  score,
  chosenBy,
});

/** The alt text of a filled slot: the item's own when it has one (it describes the real picture). */
const altFor = (slot: MediaSlotPlan, item: MediaItem) => item.alt ?? slot.alt;

async function usableItem(db: Kysely<Database>, brandId: string, id: string, format: PostFormat) {
  const item = await getMediaItem(db, id);
  if (!item || item.brandId !== brandId || !item.usable) return null;
  const kind = slotKindFor(format);
  return kind && item.kind !== kind ? null : item;
}

export async function resolveMediaPlan(
  db: Kysely<Database>,
  input: ResolveMediaInput,
): Promise<{ content: PostContent; checks: DraftCheck[] }> {
  const plan = input.content.mediaPlan;
  if (!plan || plan.slots.length === 0) return { content: input.content, checks: [] };
  const kind = slotKindFor(input.format);
  const search = (query: string, excludeIds: string[], limit = 1) =>
    searchLibrary(db, input.brandId, query, {
      ...(kind ? { kind } : {}),
      limit,
      excludeIds,
      topicId: input.topicId,
      ...(input.reuseDays !== undefined ? { reuseDays: input.reuseDays } : {}),
      ...(input.now ? { now: input.now } : {}),
    });

  const checks: DraftCheck[] = [];
  const chosen: string[] = [];
  const slots: MediaSlotPlan[] = [];
  for (const original of plan.slots) {
    let slot: MediaSlotPlan = { ...original };
    const where = `${slot.slot} media`;

    // Keep an item already in the slot, or one a person picked for this slot before.
    const kept =
      slot.resolved ??
      input.previous?.slots.find(
        (p) => p.slot === slot.slot && p.resolved && p.resolved.chosenBy !== DRAFTER_CHOICE,
      )?.resolved;
    if (kept && !chosen.includes(kept.mediaId)) {
      const item = await usableItem(db, input.brandId, kept.mediaId, input.format);
      if (item) {
        slot = {
          ...slot,
          source: 'library',
          prompt: null,
          alt: altFor(slot, item),
          resolved: { ...kept, source: item.source, kind: item.kind },
        };
        chosen.push(item.id);
        slots.push(slot);
        continue;
      }
    }
    delete slot.resolved;

    if (slot.source === 'library') {
      const [best] = await search(slot.query ?? slot.alt ?? '', chosen);
      if (best && best.score >= LIBRARY_MIN_SCORE) {
        slot = {
          ...slot,
          alt: altFor(slot, best.item),
          resolved: resolution(best.item, best.score, DRAFTER_CHOICE),
        };
        chosen.push(best.item.id);
      } else {
        checks.push({
          code: 'no_library_match',
          severity: 'warning',
          where,
          message:
            `no library match for "${slot.query ?? ''}": no usable photo fits (or every fit was ` +
            'used in the last weeks). Upload one, pick one, or generate the picture.',
          hardLimit: false,
        });
      }
    } else if (slot.source === 'generate') {
      const [best] = await search(`${slot.prompt ?? ''} ${slot.alt ?? ''}`, chosen);
      if (best && best.score >= STRONG_MATCH_SCORE) {
        checks.push({
          code: 'library_suggestion',
          severity: 'warning',
          where,
          message:
            `the library has a real photo that fits (score ${best.score.toFixed(2)})` +
            `${best.item.alt ? `: "${best.item.alt}"` : ''}. Prefer it to an AI picture.`,
          mediaId: best.item.id,
          hardLimit: false,
        });
      }
    }
    slots.push(slot);
  }
  return { content: { ...input.content, mediaPlan: { ...plan, slots } }, checks };
}

export { usableItem };

/** At most this many library items are shown to the drafter, newest first. */
export const LIBRARY_PROMPT_ITEMS = 30;
const MAX_TAGS = 8;
const MAX_ALT_CHARS = 160;

/**
 * What the brand's library holds, for the drafter to write `library` queries that match: the
 * usable items of the kind the post takes, newest first, as tags and a description. No file
 * names, storage keys, uploaders or ids. Bounded: LIBRARY_PROMPT_ITEMS items, MAX_TAGS tags
 * each, the description cut at MAX_ALT_CHARS characters.
 */
export async function libraryOverview(
  db: Kysely<Database>,
  brandId: string,
  format: PostFormat,
): Promise<{ items: LibraryEntry[]; total: number }> {
  const kind = slotKindFor(format);
  const { items, total } = await listMedia(db, brandId, {
    usable: true,
    ...(kind ? { kind } : {}),
    limit: LIBRARY_PROMPT_ITEMS,
  });
  return {
    total,
    items: items.map((item) => {
      const text = (item.alt ?? item.description)?.trim() || null;
      return {
        kind: item.kind,
        tags: item.tags.slice(0, MAX_TAGS),
        alt: text && text.length > MAX_ALT_CHARS ? `${text.slice(0, MAX_ALT_CHARS - 1)}…` : text,
      };
    }),
  };
}
