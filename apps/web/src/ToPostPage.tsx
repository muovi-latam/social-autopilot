import { useCallback, useEffect, useId, useState } from 'react';
import type { BrandInfo, ToPostItem } from '@social-autopilot/core';
import { zonedParts } from '@social-autopilot/core';
import { fetchToPost, weekArchiveUrl } from './api';
import { PostPanel } from './PostPanel';
import { platformName } from './platformNames';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const REFRESH_MS = 60_000;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const STATE_STYLE: Record<ToPostItem['state'], string> = {
  overdue: 'border-red-300 bg-red-50',
  due: 'border-amber-300 bg-amber-50',
  upcoming: 'border-slate-200 bg-white',
  scheduled_elsewhere: 'border-emerald-300 bg-emerald-50',
  to_confirm: 'border-amber-300 bg-amber-50',
};
const STATE_TEXT: Record<ToPostItem['state'], string> = {
  overdue: 'Overdue',
  due: 'Post now',
  upcoming: 'Upcoming',
  scheduled_elsewhere: 'Scheduled on the platform',
  to_confirm: 'Confirm it is up',
};

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** The Monday of a date's week. */
const mondayOf = (date: string) =>
  addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** The post a reminder's link points to: `#/to-post?post=<id>`. */
const postFromHash = () =>
  new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('post');

/**
 * Posts to be posted by hand (issue #13): overdue, today and upcoming, in the brand's time
 * zone, refreshed every minute. A post whose time came shows "Post now"; one scheduled on the
 * platform whose time came asks to be confirmed (issue #46). "Download all for this week" gets
 * one zip of the week's files and texts.
 */
export function ToPostPage({ brand, onSpend }: { brand: BrandInfo | null; onSpend: () => void }) {
  const timeZone = brand?.timezone ?? 'UTC';
  const [items, setItems] = useState<ToPostItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string | null>(postFromHash);
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const reviewerId = useId();

  const refresh = useCallback(
    (signal?: AbortSignal) =>
      fetchToPost(14, signal)
        .then((response) => {
          setItems(response.items);
          setError(null);
          setLoaded(true);
        })
        .catch((e: unknown) => {
          if (!signal?.aborted) setError(errorText(e));
        }),
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refresh]);

  const today = zonedParts(new Date(), timeZone).date;
  const dayOf = (item: ToPostItem) => zonedParts(item.scheduledAt, timeZone).date;
  const waiting = (i: ToPostItem) => i.state !== 'overdue' && i.state !== 'to_confirm';
  const groups: [string, ToPostItem[]][] = [
    ['Overdue', items.filter((i) => i.state === 'overdue')],
    ['To confirm', items.filter((i) => i.state === 'to_confirm')],
    ['Today', items.filter((i) => waiting(i) && dayOf(i) === today)],
    ['Upcoming', items.filter((i) => waiting(i) && dayOf(i) > today)],
  ];
  const due = items.filter((i) => i.state === 'due' || i.state === 'overdue').length;
  const toConfirm = items.filter((i) => i.state === 'to_confirm').length;
  const thisWeek = mondayOf(today);
  const weeks = [
    { label: 'this week', start: thisWeek },
    { label: 'next week', start: addDays(thisWeek, 7) },
  ].map((w) => ({
    ...w,
    count: items.filter((i) => dayOf(i) >= w.start && dayOf(i) < addDays(w.start, 7)).length,
  }));

  return (
    <main className="mx-auto max-w-6xl p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">To post</h1>
          <p className="text-sm text-slate-500">
            Approved posts to put up by hand, times in {timeZone}
          </p>
        </div>
        <div className="flex flex-col">
          <label htmlFor={reviewerId} className="text-sm font-medium">
            Your name (recorded when you mark a post)
          </label>
          {/* TODO(auth): the name is taken as given until there is a login. */}
          <input
            id={reviewerId}
            className="rounded border border-slate-300 px-2 py-1"
            value={reviewer}
            onChange={(e) => {
              setReviewer(e.target.value);
              localStorage.setItem(REVIEWER_KEY, e.target.value);
            }}
            autoComplete="name"
          />
        </div>
      </div>

      <p role="status" aria-live="polite" className="mb-3 text-sm">
        {[
          due > 0 ? `${due} post(s) to put up now.` : '',
          toConfirm > 0 ? `${toConfirm} scheduled post(s) to confirm.` : '',
        ]
          .filter(Boolean)
          .join(' ') || (loaded ? 'Nothing is due yet.' : '')}
      </p>
      <section aria-label="Download the week" className="mb-4 flex flex-wrap items-center gap-2">
        {weeks.map((w) =>
          w.count > 0 ? (
            <a
              key={w.start}
              className="rounded border border-slate-300 px-3 py-1"
              href={weekArchiveUrl(w.start)}
              download
            >
              Download all for {w.label} ({w.count} post{w.count === 1 ? '' : 's'})
            </a>
          ) : (
            <span key={w.start} className="text-sm text-slate-500">
              Nothing to download for {w.label}.
            </span>
          ),
        )}
        <span className="text-xs text-slate-500">
          One zip: a folder per day, post and platform, with the files and a text file to copy from.
        </span>
      </section>
      {error && (
        <p role="alert" className="text-red-700">
          Could not load the posts: {error}
        </p>
      )}

      <div className={`grid gap-4 ${selected ? 'lg:grid-cols-[minmax(0,1fr)_26rem]' : ''}`}>
        <div className="space-y-4">
          {groups.map(([title, list]) => (
            <section key={title} aria-label={title}>
              <h2 className="mb-1 text-lg font-medium">
                {title} ({list.length})
              </h2>
              {list.length === 0 ? (
                <p className="text-sm text-slate-500">None.</p>
              ) : (
                <ul className="space-y-1">
                  {list.map((item) => {
                    const at = zonedParts(item.scheduledAt, timeZone);
                    return (
                      <li key={item.postId}>
                        <button
                          type="button"
                          aria-pressed={selected === item.postId}
                          onClick={() => setSelected(item.postId)}
                          className={`w-full rounded border p-2 text-left text-sm ${STATE_STYLE[item.state]}`}
                        >
                          <span className="font-medium">{STATE_TEXT[item.state]}</span> ·{' '}
                          {at.date === today ? at.time : `${at.date} ${at.time}`} ·{' '}
                          <span>{platformName(item.platform)}</span> {item.format} ·{' '}
                          {item.topicTitle ?? item.excerpt}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}
        </div>
        {selected && (
          <PostPanel
            key={selected}
            postId={selected}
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
