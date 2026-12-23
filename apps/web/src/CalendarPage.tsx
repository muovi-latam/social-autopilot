import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  BrandInfo,
  CalendarEntry,
  ConnectionsResponse,
  Platform,
  PostDetail,
  PostStatus,
} from '@social-autopilot/core';
import {
  addDays,
  platformSchema,
  postStatusSchema,
  zonedParts,
  zonedToUtc,
} from '@social-autopilot/core';
import { fetchCalendar, fetchConnections, fetchPost, fetchTopics, schedulePost } from './api';
import type { CalendarFilters } from './calendarView';
import {
  NO_AUDIENCE,
  coverOf,
  feedOrder,
  hashParams,
  hashWith,
  matchesFilters,
  parseFilters,
  writeFilters,
} from './calendarView';
import { FeedPreview } from './FeedPreview';
import { PostPanel } from './PostPanel';
import { PostThumb, entryLabel } from './PostThumb';
import { PostViewer } from './PostViewer';
import { platformName } from './platformNames';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const DEFAULT_TIME = '09:00';

/** Status colours, with a legend: the colour is never the only signal (the status is in the label). */
export const STATUS_STYLE: Record<PostStatus, string> = {
  draft: 'border-slate-300 bg-slate-100 text-slate-800',
  approved: 'border-sky-300 bg-sky-100 text-sky-900',
  scheduled: 'border-emerald-300 bg-emerald-100 text-emerald-900',
  published: 'border-violet-300 bg-violet-100 text-violet-900',
  failed: 'border-red-300 bg-red-100 text-red-900',
  rejected: 'border-amber-300 bg-amber-100 text-amber-900',
};
const LEGEND: PostStatus[] = ['draft', 'approved', 'scheduled', 'published', 'failed', 'rejected'];
/** How many post details (for the covers) load at once. */
const DETAIL_CONCURRENCY = 4;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Day of the week of an ISO date, Monday = 0. */
const weekdayOf = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
const mondayOf = (date: string) => addDays(date, -weekdayOf(date));
const monthOf = (date: string) => date.slice(0, 7);
const monthLabel = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
const dayLabel = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

/** The days a view shows: whole weeks, Monday first. */
function daysOf(view: 'month' | 'week', anchor: string): string[] {
  if (view === 'week') return Array.from({ length: 7 }, (_, i) => addDays(mondayOf(anchor), i));
  const start = mondayOf(`${monthOf(anchor)}-01`);
  const days: string[] = [];
  for (let day = start; days.length < 42; day = addDays(day, 1)) {
    if (days.length % 7 === 0 && days.length >= 28 && monthOf(day) !== monthOf(anchor)) break;
    days.push(day);
  }
  return days;
}

/** The day a post sits on, in the brand's time zone: its time, else its topic's planned day. */
function dayOf(entry: CalendarEntry, timeZone: string): string | null {
  const at = entry.post.scheduledAt ?? entry.post.publishedAt;
  return at ? zonedParts(at, timeZone).date : entry.plannedFor;
}

const movable = (entry: CalendarEntry) =>
  entry.post.status === 'approved' || entry.post.status === 'scheduled';

const ARROW_DAYS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -7,
  ArrowDown: 7,
};

type Load = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready' };

/** Runs `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  });
  await Promise.all(workers);
}

/** A render the worker has not finished: its cover is worth fetching again on a refresh. */
const renderInProgress = (detail: PostDetail | undefined) => {
  const cover = coverOf(detail);
  return cover.kind === 'pending' && (cover.status === 'queued' || cover.status === 'rendering');
};

/**
 * Month and week views of the brand's posts, with the post panel (issue #11): each post as a
 * thumbnail of its render with its platform and status, filters kept in the URL, the Instagram
 * feed preview and a full-size viewer (issue #44).
 */
export function CalendarPage({ brand, onSpend }: { brand: BrandInfo | null; onSpend: () => void }) {
  const timeZone = brand?.timezone ?? 'UTC';
  const today = zonedParts(new Date(), timeZone).date;
  const [view, setView] = useState<'month' | 'week'>('month');
  const [anchor, setAnchor] = useState(today);
  const [filters, setFiltersState] = useState<CalendarFilters>(() =>
    parseFilters(hashParams(window.location.hash)),
  );
  const [entries, setEntries] = useState<CalendarEntry[]>([]);
  const [details, setDetails] = useState<ReadonlyMap<string, PostDetail>>(() => new Map());
  const [audiences, setAudiences] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const [viewing, setViewing] = useState<string | null>(null);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [selected, setSelected] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const reviewerId = useId();
  const platformId = useId();
  const statusId = useId();
  const audienceId = useId();
  const dragged = useRef<string | null>(null);
  /** The version each post's detail was fetched for: a new version fetches it again. */
  const fetchedFor = useRef(new Map<string, string | null>());

  /** Sets the filters and keeps them in the URL (`#/calendar?platform=…&status=…`). */
  const setFilters = (next: CalendarFilters) => {
    setFiltersState(next);
    const hash = hashWith(
      window.location.hash,
      writeFilters(hashParams(window.location.hash), next),
    );
    window.history.replaceState(null, '', hash);
  };
  useEffect(() => {
    const onHash = () => setFiltersState(parseFilters(hashParams(window.location.hash)));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const days = useMemo(() => daysOf(view, anchor), [view, anchor]);
  const first = days[0] ?? anchor;
  const last = days.at(-1) ?? anchor;

  const refresh = useCallback(
    (signal?: AbortSignal) =>
      fetchCalendar(
        {
          from: zonedToUtc(first, '00:00', timeZone),
          to: zonedToUtc(addDays(last, 1), '00:00', timeZone),
        },
        signal,
      )
        .then((response) => {
          setEntries(response.entries);
          setLoad({ kind: 'ready' });
        })
        .catch((error: unknown) => {
          if (!signal?.aborted) setLoad({ kind: 'error', message: errorText(error) });
        }),
    [first, last, timeZone],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  // Each post's detail, for its cover: fetched once per version, a few at a time.
  useEffect(() => {
    const wanted = entries.filter(
      (e) =>
        !fetchedFor.current.has(e.post.id) ||
        fetchedFor.current.get(e.post.id) !== e.latestVersionId,
    );
    if (wanted.length === 0) return;
    for (const e of wanted) fetchedFor.current.set(e.post.id, e.latestVersionId);
    // Not aborted on a new range: a detail that arrives late is kept for when it is shown again.
    void eachLimited(wanted, DETAIL_CONCURRENCY, async (e) => {
      try {
        const detail = await fetchPost(e.post.id);
        setDetails((prev) => new Map(prev).set(detail.id, detail));
      } catch {
        // Not fatal: the thumbnail keeps its placeholder; the next refresh tries again.
        fetchedFor.current.delete(e.post.id);
      }
    });
  }, [entries]);

  // The audience of each post's topic, from the topics of the weeks shown (and the week before,
  // for a post scheduled after its topic's week).
  useEffect(() => {
    const weeks = [addDays(mondayOf(first), -7)];
    for (let week = mondayOf(first); week <= last; week = addDays(week, 7)) weeks.push(week);
    const controller = new AbortController();
    void Promise.allSettled(weeks.map((w) => fetchTopics(w, controller.signal))).then((results) => {
      if (controller.signal.aborted) return;
      setAudiences((prev) => {
        const next = new Map(prev);
        for (const result of results) {
          if (result.status !== 'fulfilled') continue;
          for (const topic of result.value.topics) next.set(topic.id, topic.audience);
        }
        return next;
      });
    });
    return () => controller.abort();
  }, [first, last]);

  // Connection warnings (expiry, revocation, pauses) shown above the calendar (issue #23).
  const [connections, setConnections] = useState<ConnectionsResponse | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchConnections(controller.signal)
      .then(setConnections)
      .catch(() => setConnections(null));
    return () => controller.abort();
  }, []);
  const connectionWarnings = useMemo(() => {
    if (!connections) return [];
    const api = connections.connections.filter((c) => c.mode === 'api');
    const lines = api.flatMap((c) => c.warnings.map((w) => `${c.platform}: ${w}`));
    if (api.length > 0 && connections.brandPaused)
      lines.unshift('Publishing is paused for the brand.');
    for (const c of api) if (c.paused) lines.push(`${c.platform}: publishing is paused.`);
    if (api.length > 0 && !connections.publishingEnabled) {
      lines.push('Publishing through APIs is off on this server (PUBLISHING_ENABLED).');
    }
    return lines;
  }, [connections]);

  const audienceOf = useCallback(
    (entry: CalendarEntry) =>
      entry.post.topicId ? (audiences.get(entry.post.topicId) ?? null) : null,
    [audiences],
  );
  const shown = useMemo(
    () => entries.filter((e) => matchesFilters(e, audienceOf, filters)),
    [entries, audienceOf, filters],
  );
  const feed = useMemo(
    () => feedOrder(entries, monthOf(anchor), timeZone),
    [entries, anchor, timeZone],
  );
  const audienceOptions = useMemo(() => {
    const ids = new Set(brand?.audiences.map((a) => a.id) ?? []);
    for (const audience of audiences.values()) if (audience) ids.add(audience);
    if (filters.audience && filters.audience !== NO_AUDIENCE) ids.add(filters.audience);
    return [...ids].sort();
  }, [brand, audiences, filters.audience]);

  /** The post opened in the viewer and its topic's other platforms. */
  const viewerPosts = useMemo(() => {
    const opened = entries.find((e) => e.post.id === viewing);
    if (!opened) return [];
    const siblings = opened.post.topicId
      ? entries.filter((e) => e.post.topicId === opened.post.topicId)
      : [opened];
    return siblings.map((entry) => ({ entry, detail: details.get(entry.post.id) }));
  }, [entries, details, viewing]);

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const entry of shown) {
      const day = dayOf(entry, timeZone);
      if (day) map.set(day, [...(map.get(day) ?? []), entry]);
    }
    return map;
  }, [shown, timeZone]);

  /** Moves an approved or scheduled post to another day, keeping its time of day. */
  const moveTo = async (postId: string, day: string) => {
    const entry = entries.find((e) => e.post.id === postId);
    if (!entry || !movable(entry)) {
      setAnnouncement('Only approved or scheduled posts can be moved: approve it first.');
      return;
    }
    const time = entry.post.scheduledAt
      ? zonedParts(entry.post.scheduledAt, timeZone).time
      : DEFAULT_TIME;
    try {
      await schedulePost(postId, zonedToUtc(day, time, timeZone));
      setAnnouncement(`Scheduled the ${entry.post.platform} post for ${dayLabel(day)} at ${time}.`);
      await refresh();
    } catch (error) {
      setAnnouncement(`Could not move the post: ${errorText(error)}`);
    }
  };

  const step = (direction: -1 | 1) => {
    if (view === 'week') {
      setAnchor(addDays(anchor, 7 * direction));
      return;
    }
    const [y = 2000, m = 1] = anchor.split('-').map(Number);
    setAnchor(new Date(Date.UTC(y, m - 1 + direction, 1)).toISOString().slice(0, 10));
  };

  const saveReviewer = (value: string) => {
    setReviewer(value);
    localStorage.setItem(REVIEWER_KEY, value);
  };

  const timeOf = (entry: CalendarEntry) =>
    entry.post.scheduledAt ? zonedParts(entry.post.scheduledAt, timeZone).time : null;

  /** The thumbnail button of a post: opens the viewer; drag or Alt+arrow moves it. */
  const thumbButton = (entry: CalendarEntry, day: string) => (
    <button
      type="button"
      draggable={movable(entry)}
      onDragStart={(e) => {
        dragged.current = entry.post.id;
        e.dataTransfer.setData('text/plain', entry.post.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => {
        dragged.current = null;
      }}
      onKeyDown={(e) => {
        const delta = e.altKey ? ARROW_DAYS[e.key] : undefined;
        if (delta === undefined) return;
        e.preventDefault();
        void moveTo(entry.post.id, addDays(day, delta));
      }}
      onClick={() => setViewing(entry.post.id)}
      aria-haspopup="dialog"
      aria-label={entryLabel(entry, timeOf(entry))}
      className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
    >
      <PostThumb
        entry={entry}
        detail={details.get(entry.post.id)}
        time={timeOf(entry)}
        selected={selected === entry.post.id}
        statusClass={STATUS_STYLE[entry.post.status]}
      />
    </button>
  );

  const select = 'rounded border border-slate-300 px-2 py-1';
  const filtered = filters.platform || filters.status || filters.audience;
  const daysWithPosts = days.filter(
    (day) => (view === 'week' || monthOf(day) === monthOf(anchor)) && byDay.has(day),
  );

  return (
    <main className="mx-auto max-w-7xl p-3 sm:p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Calendar</h1>
          <p className="text-sm text-slate-500">Times in {timeZone}</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-0 flex-col">
            <label htmlFor={reviewerId} className="text-sm font-medium">
              Your name (recorded on approvals and edits)
            </label>
            {/* TODO(auth): the name is taken as given until there is a login. */}
            <input
              id={reviewerId}
              className="min-w-0 rounded border border-slate-300 px-2 py-1"
              value={reviewer}
              onChange={(e) => saveReviewer(e.target.value)}
              autoComplete="name"
            />
          </div>
          <div role="group" aria-label="View" className="flex">
            {(['month', 'week'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={`border border-slate-300 px-3 py-1 capitalize first:rounded-l last:rounded-r ${view === v ? 'bg-slate-900 text-white' : 'bg-white'}`}
              >
                {v}
              </button>
            ))}
          </div>
        </div>
      </div>

      <fieldset className="mb-3 flex flex-wrap items-end gap-3">
        <legend className="sr-only">Filters</legend>
        <div className="flex flex-col">
          <label htmlFor={platformId} className="text-sm font-medium">
            Platform
          </label>
          <select
            id={platformId}
            className={select}
            value={filters.platform ?? ''}
            onChange={(e) =>
              setFilters({ ...filters, platform: (e.target.value || null) as Platform | null })
            }
          >
            <option value="">All platforms</option>
            {platformSchema.options.map((p) => (
              <option key={p} value={p}>
                {platformName(p)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col">
          <label htmlFor={statusId} className="text-sm font-medium">
            Status
          </label>
          <select
            id={statusId}
            className={select}
            value={filters.status ?? ''}
            onChange={(e) =>
              setFilters({ ...filters, status: (e.target.value || null) as PostStatus | null })
            }
          >
            <option value="">All statuses</option>
            {postStatusSchema.options.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col">
          <label htmlFor={audienceId} className="text-sm font-medium">
            Audience
          </label>
          <select
            id={audienceId}
            className={select}
            value={filters.audience ?? ''}
            onChange={(e) => setFilters({ ...filters, audience: e.target.value || null })}
          >
            <option value="">All audiences</option>
            {audienceOptions.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
            <option value={NO_AUDIENCE}>No audience</option>
          </select>
        </div>
        {filtered && (
          <button
            type="button"
            className="rounded border border-slate-300 px-2 py-1"
            onClick={() => setFilters({ platform: null, status: null, audience: null })}
          >
            Clear filters
          </button>
        )}
        <p className="text-sm text-slate-600" aria-live="polite">
          {filtered ? `${shown.length} of ${entries.length} posts shown` : ''}
        </p>
      </fieldset>

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="rounded border border-slate-300 px-2 py-1"
            onClick={() => step(-1)}
            aria-label={view === 'week' ? 'Previous week' : 'Previous month'}
          >
            ←
          </button>
          <button
            type="button"
            className="rounded border border-slate-300 px-2 py-1"
            onClick={() => setAnchor(today)}
          >
            Today
          </button>
          <button
            type="button"
            className="rounded border border-slate-300 px-2 py-1"
            onClick={() => step(1)}
            aria-label={view === 'week' ? 'Next week' : 'Next month'}
          >
            →
          </button>
          <h2 className="ml-2 text-lg font-medium">
            {view === 'month' ? monthLabel(anchor) : `${dayLabel(first)} – ${dayLabel(last)}`}
          </h2>
        </div>
        <ul aria-label="Status colours" className="flex flex-wrap gap-2 text-xs">
          {LEGEND.map((status) => (
            <li key={status} className={`rounded border px-2 py-0.5 ${STATUS_STYLE[status]}`}>
              {status}
            </li>
          ))}
        </ul>
      </div>

      {connectionWarnings.length > 0 && (
        <div
          role="alert"
          className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p className="font-medium">
            Publishing needs attention (
            <a className="underline" href="#/connections">
              Connections
            </a>
            ):
          </p>
          <ul className="list-disc pl-5">
            {connectionWarnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <p className="mb-2 text-sm text-slate-500">
        Open a post to see it full size. Drag an approved or scheduled post to another day, or focus
        it and press Alt with an arrow key (a day left or right, a week up or down). The post panel
        has a date and time picker.
      </p>
      <p role="status" aria-live="polite" className="mb-2 min-h-5 text-sm text-slate-700">
        {announcement}
      </p>
      {load.kind === 'loading' && <p className="text-slate-500">Loading the calendar…</p>}
      {load.kind === 'error' && (
        <p role="alert" className="text-red-700">
          Could not load the calendar: {load.message}
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          {/* Narrow screens: the days that have posts, as a list. */}
          <ol aria-label="Posts by day" className="space-y-3 sm:hidden">
            {daysWithPosts.length === 0 && load.kind === 'ready' && (
              <li className="text-sm text-slate-500">No posts in this {view}.</li>
            )}
            {daysWithPosts.map((day) => (
              <li key={day}>
                <h3 className={`mb-1 text-sm font-medium ${day === today ? 'underline' : ''}`}>
                  {dayLabel(day)}
                </h3>
                <ul className="grid grid-cols-3 gap-2">
                  {(byDay.get(day) ?? []).map((entry) => (
                    <li key={entry.post.id}>{thumbButton(entry, day)}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>

          <table className="hidden w-full table-fixed border-collapse bg-white text-sm sm:table">
            <caption className="sr-only">
              Posts by day, {view === 'month' ? monthLabel(anchor) : `week of ${dayLabel(first)}`}
            </caption>
            <thead>
              <tr>
                {WEEKDAYS.map((d) => (
                  <th
                    key={d}
                    scope="col"
                    className="border border-slate-200 p-1 text-left font-medium"
                  >
                    {d}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: days.length / 7 }, (_, row) => (
                <tr key={row}>
                  {days.slice(row * 7, row * 7 + 7).map((day) => {
                    const inMonth = view === 'week' || monthOf(day) === monthOf(anchor);
                    const items = byDay.get(day) ?? [];
                    return (
                      <td
                        key={day}
                        className={`h-28 border border-slate-200 p-1 align-top ${inMonth ? '' : 'bg-slate-50 text-slate-400'} ${day === today ? 'ring-2 ring-slate-400 ring-inset' : ''}`}
                        onDragOver={(e) => {
                          if (dragged.current) e.preventDefault();
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const id = dragged.current;
                          dragged.current = null;
                          if (id) void moveTo(id, day);
                        }}
                      >
                        <p className="mb-1 text-xs">
                          <span className="sr-only">{dayLabel(day)}</span>
                          <span aria-hidden="true">{Number(day.slice(8))}</span>
                        </p>
                        <ul className="grid grid-cols-[repeat(auto-fill,minmax(3.25rem,1fr))] gap-1">
                          {items.map((entry) => (
                            <li key={entry.post.id}>{thumbButton(entry, day)}</li>
                          ))}
                        </ul>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="grid content-start justify-items-center gap-4 lg:justify-items-stretch">
          {selected && (
            <div className="w-full">
              <PostPanel
                key={selected}
                postId={selected}
                plannedFor={entries.find((e) => e.post.id === selected)?.plannedFor ?? null}
                timeZone={timeZone}
                reviewer={reviewer}
                onClose={() => setSelected(null)}
                onChange={async () => {
                  onSpend();
                  // The changed post, and any render still running, load their covers again.
                  fetchedFor.current.delete(selected);
                  for (const [id, detail] of details) {
                    if (renderInProgress(detail)) fetchedFor.current.delete(id);
                  }
                  await refresh();
                }}
              />
            </div>
          )}
          {view === 'month' && (
            <FeedPreview
              entries={feed}
              details={details}
              brandName={brand?.name ?? 'Your brand'}
              monthLabel={monthLabel(anchor)}
              onOpen={(entry) => setViewing(entry.post.id)}
            />
          )}
        </div>
      </div>

      {viewing && viewerPosts.length > 0 && (
        <PostViewer
          key={viewing}
          posts={viewerPosts}
          initialPostId={viewing}
          onClose={() => setViewing(null)}
          onReview={(postId) => {
            setViewing(null);
            setSelected(postId);
          }}
        />
      )}
    </main>
  );
}
