import type {
  CalendarEntry,
  Platform,
  PostDetail,
  PostStatus,
  RenderFile,
  RenderSet,
} from '@social-autopilot/core';
import {
  calendarCoverOf,
  latestRenderedFiles,
  platformSchema,
  postStatusSchema,
  zonedParts,
} from '@social-autopilot/core';

/**
 * The pure parts of the calendar's month of thumbnails (issue #44): the filters and their place
 * in the URL, the viewer's cover, when to poll for renders, the Instagram feed preview's order
 * and the keys of the full-size viewer. Kept apart from the components so they are tested
 * without a DOM.
 */

// --- Filters ------------------------------------------------------------------------

export interface CalendarFilters {
  platform: Platform | null;
  status: PostStatus | null;
  /** An audience id from the brand kit, or `NO_AUDIENCE` for posts whose topic names none. */
  audience: string | null;
}

/** The audience filter's value for posts whose topic has no audience (or no topic). */
export const NO_AUDIENCE = 'none';

export const NO_FILTERS: CalendarFilters = { platform: null, status: null, audience: null };

const oneOf = <T extends string>(options: readonly T[], value: string | null): T | null =>
  value !== null && (options as readonly string[]).includes(value) ? (value as T) : null;

/** The filters in a query string (`platform=instagram&status=draft`); unknown values are ignored. */
export function parseFilters(params: URLSearchParams): CalendarFilters {
  const audience = params.get('audience')?.trim() ?? '';
  return {
    platform: oneOf(platformSchema.options, params.get('platform')),
    status: oneOf(postStatusSchema.options, params.get('status')),
    audience: audience === '' ? null : audience,
  };
}

/** The filters set on `params` (a copy): an unset filter is removed, other parameters stay. */
export function writeFilters(params: URLSearchParams, filters: CalendarFilters): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of ['platform', 'status', 'audience'] as const) {
    const value = filters[key];
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next;
}

/** The query of a `#/page?query` hash. */
export const hashParams = (hash: string): URLSearchParams => {
  const at = hash.indexOf('?');
  return new URLSearchParams(at === -1 ? '' : hash.slice(at + 1));
};

/** `#/page` with `params` as its query (none when empty). */
export const hashWith = (hash: string, params: URLSearchParams): string => {
  const page = hash.split('?')[0] || '#/calendar';
  const query = params.toString();
  return query ? `${page}?${query}` : page;
};

export function matchesFilters(
  entry: CalendarEntry,
  audienceOf: (entry: CalendarEntry) => string | null,
  filters: CalendarFilters,
): boolean {
  if (filters.platform && entry.post.platform !== filters.platform) return false;
  if (filters.status && entry.post.status !== filters.status) return false;
  if (filters.audience) {
    const audience = audienceOf(entry);
    if (filters.audience === NO_AUDIENCE ? audience !== null : audience !== filters.audience) {
      return false;
    }
  }
  return true;
}

// --- Covers ---------------------------------------------------------------------------

/**
 * What the full-size viewer shows, from a post's detail (the viewer loads the details of the
 * posts it opens; the calendar's thumbnails come from each entry's `cover`, in one request).
 */
export type Cover =
  | { kind: 'image'; file: RenderFile; slides: RenderFile[] }
  | { kind: 'video'; file: RenderFile; slides: RenderFile[] }
  | { kind: 'pending'; status: RenderSet['status'] | 'none' }
  | { kind: 'text' };

/** The files of the newest finished render of the latest version, slides in order. */
export const renderedFiles = (detail: PostDetail): RenderFile[] => latestRenderedFiles(detail);

/**
 * The viewer's cover: a video's file, else the slides or the image. A post without a template is
 * a text post; one not rendered yet says where its render is.
 */
export function coverOf(detail: PostDetail | undefined): Cover {
  if (!detail) return { kind: 'pending', status: 'none' };
  const cover = calendarCoverOf(detail);
  if (cover.kind === 'video' && cover.file) {
    return { kind: 'video', file: cover.file, slides: [cover.file] };
  }
  const files = renderedFiles(detail);
  const first = files[0];
  if (cover.kind === 'image' && first) return { kind: 'image', file: first, slides: files };
  if (cover.kind === 'text') return { kind: 'text' };
  return { kind: 'pending', status: cover.renderStatus };
}

export const PENDING_TEXT: Record<RenderSet['status'] | 'none', string> = {
  none: 'Not rendered yet',
  queued: 'Render queued',
  rendering: 'Rendering…',
  done: 'Rendered',
  failed: 'Render failed',
};

/** A render of the entry the worker has not finished: queued or rendering. */
export const renderInProgress = (entry: CalendarEntry) =>
  entry.cover.renderStatus === 'queued' || entry.cover.renderStatus === 'rendering';

/** How often the calendar asks again while a post it shows is being rendered. */
export const RENDER_POLL_MS = 10_000;

/**
 * Calls `tick` every RENDER_POLL_MS while one of `entries` (the posts shown) is queued or
 * rendering; nothing when none is. Returns the stop. The calendar starts it again with each new
 * list, so it stops by itself once the last render has finished.
 */
export function pollRenders(
  entries: readonly CalendarEntry[],
  tick: () => void,
  every: number = RENDER_POLL_MS,
): () => void {
  if (!entries.some(renderInProgress)) return () => undefined;
  const timer = setInterval(tick, every);
  return () => clearInterval(timer);
}

// --- Instagram feed preview ---------------------------------------------------------

/** The statuses whose posts will be on the grid. */
const ON_GRID: ReadonlySet<PostStatus> = new Set(['approved', 'scheduled', 'published']);

/** When a post goes (or went) out: its time, else its planned day. */
const sortKey = (entry: CalendarEntry) =>
  entry.post.publishedAt ??
  entry.post.scheduledAt ??
  (entry.plannedFor ? `${entry.plannedFor}T23:59:59Z` : '');

/**
 * The brand's Instagram posts of a month as its profile grid shows them: approved, scheduled and
 * published ones, newest first. `month` is `YYYY-MM` in the brand's time zone.
 */
export function feedOrder(
  entries: CalendarEntry[],
  month: string,
  timeZone: string,
): CalendarEntry[] {
  return entries
    .filter((e) => e.post.platform === 'instagram' && ON_GRID.has(e.post.status))
    .filter((e) => {
      const at = e.post.publishedAt ?? e.post.scheduledAt;
      const day = at ? zonedParts(at, timeZone).date : e.plannedFor;
      return day?.slice(0, 7) === month;
    })
    .sort((a, b) => {
      const diff = new Date(sortKey(b)).getTime() - new Date(sortKey(a)).getTime();
      return diff || b.post.createdAt.localeCompare(a.post.createdAt);
    });
}

// --- The full-size viewer -----------------------------------------------------------

export type ViewerAction = { kind: 'close' } | { kind: 'slide'; index: number } | null;

/** What a key does in the viewer: Esc closes; the arrows, Home and End move between slides. */
export function viewerKey(key: string, index: number, count: number): ViewerAction {
  if (key === 'Escape') return { kind: 'close' };
  if (count < 2) return null;
  if (key === 'ArrowRight') return { kind: 'slide', index: Math.min(index + 1, count - 1) };
  if (key === 'ArrowLeft') return { kind: 'slide', index: Math.max(index - 1, 0) };
  if (key === 'Home') return { kind: 'slide', index: 0 };
  if (key === 'End') return { kind: 'slide', index: count - 1 };
  return null;
}

/** A horizontal swipe of at least 40 px: the next slide on a swipe left, the previous on a right. */
export function swipeTarget(dx: number, dy: number, index: number, count: number): number {
  if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return index;
  return dx < 0 ? Math.min(index + 1, count - 1) : Math.max(index - 1, 0);
}

/**
 * The focus trap: the element Tab (or Shift+Tab) should move to when focus would leave the
 * dialog, or null to let the browser move it. `current` is the index of the focused element in
 * `count` focusable ones, -1 when focus is outside them.
 */
export function trapTarget(current: number, count: number, backwards: boolean): number | null {
  if (count === 0) return null;
  if (current === -1) return backwards ? count - 1 : 0;
  if (backwards && current === 0) return count - 1;
  if (!backwards && current === count - 1) return 0;
  return null;
}
