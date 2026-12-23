import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  BrandInfo,
  CalendarEntry,
  ConnectionsResponse,
  Platform,
  PostStatus,
} from '@social-autopilot/core';
import { addDays, platformSchema, zonedParts, zonedToUtc } from '@social-autopilot/core';
import { fetchCalendar, fetchConnections, schedulePost } from './api';
import { PostPanel } from './PostPanel';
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

/** Month and week views of the brand's posts, with the post panel (issue #11). */
export function CalendarPage({ brand, onSpend }: { brand: BrandInfo | null; onSpend: () => void }) {
  const timeZone = brand?.timezone ?? 'UTC';
  const today = zonedParts(new Date(), timeZone).date;
  const [view, setView] = useState<'month' | 'week'>('month');
  const [anchor, setAnchor] = useState(today);
  const [platform, setPlatform] = useState<Platform | ''>('');
  const [entries, setEntries] = useState<CalendarEntry[]>([]);
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [selected, setSelected] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const reviewerId = useId();
  const platformId = useId();
  const dragged = useRef<string | null>(null);

  const days = useMemo(() => daysOf(view, anchor), [view, anchor]);
  const first = days[0] ?? anchor;
  const last = days.at(-1) ?? anchor;

  const refresh = useCallback(
    (signal?: AbortSignal) =>
      fetchCalendar(
        {
          from: zonedToUtc(first, '00:00', timeZone),
          to: zonedToUtc(addDays(last, 1), '00:00', timeZone),
          platform: platform || undefined,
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
    [first, last, platform, timeZone],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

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

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const entry of entries) {
      const day = dayOf(entry, timeZone);
      if (day) map.set(day, [...(map.get(day) ?? []), entry]);
    }
    return map;
  }, [entries, timeZone]);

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

  return (
    <main className="mx-auto max-w-6xl p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Calendar</h1>
          <p className="text-sm text-slate-500">Times in {timeZone}</p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col">
            <label htmlFor={reviewerId} className="text-sm font-medium">
              Your name (recorded on approvals and edits)
            </label>
            {/* TODO(auth): the name is taken as given until there is a login. */}
            <input
              id={reviewerId}
              className="rounded border border-slate-300 px-2 py-1"
              value={reviewer}
              onChange={(e) => saveReviewer(e.target.value)}
              autoComplete="name"
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor={platformId} className="text-sm font-medium">
              Platform
            </label>
            <select
              id={platformId}
              className="rounded border border-slate-300 px-2 py-1"
              value={platform}
              onChange={(e) => setPlatform(e.target.value as Platform | '')}
            >
              <option value="">All platforms</option>
              {platformSchema.options.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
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

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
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
        Drag an approved or scheduled post to another day, or focus it and press Alt with an arrow
        key (a day left or right, a week up or down). The post panel has a date and time picker.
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

      <div className={`grid gap-4 ${selected ? 'lg:grid-cols-[minmax(0,1fr)_26rem]' : ''}`}>
        <table className="w-full table-fixed border-collapse bg-white text-sm">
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
                      <ul className="space-y-1">
                        {items.map((entry) => (
                          <li key={entry.post.id}>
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
                              onClick={() => setSelected(entry.post.id)}
                              aria-pressed={selected === entry.post.id}
                              aria-label={
                                `${entry.post.platform} ${entry.post.format}, ${entry.post.status}` +
                                (timeOf(entry) ? ` at ${timeOf(entry)}` : ', no time yet') +
                                `: ${entry.topicTitle ?? entry.excerpt}` +
                                (entry.blockingCount > 0
                                  ? `, ${entry.blockingCount} blocking check(s)`
                                  : '') +
                                (entry.publication &&
                                entry.publication.status !== 'published' &&
                                !(
                                  entry.publication.mode === 'manual' &&
                                  entry.publication.status === 'queued'
                                )
                                  ? `, publishing ${entry.publication.status}`
                                  : '')
                              }
                              className={`w-full truncate rounded border px-1 py-0.5 text-left text-xs ${STATUS_STYLE[entry.post.status]} ${selected === entry.post.id ? 'outline-2 outline-slate-900' : ''}`}
                            >
                              {timeOf(entry) ? `${timeOf(entry)} ` : ''}
                              <span className="font-medium">
                                {platformName(entry.post.platform)}
                              </span>{' '}
                              {entry.blockingCount > 0 ? '⚠ ' : ''}
                              {entry.topicTitle ?? entry.excerpt}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>

        {selected && (
          <PostPanel
            key={selected}
            postId={selected}
            plannedFor={entries.find((e) => e.post.id === selected)?.plannedFor ?? null}
            timeZone={timeZone}
            reviewer={reviewer}
            onClose={() => setSelected(null)}
            onChange={async () => {
              onSpend();
              await refresh();
            }}
          />
        )}
      </div>
    </main>
  );
}
