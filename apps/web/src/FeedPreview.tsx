import type { CalendarEntry, PostDetail } from '@social-autopilot/core';
import { PostCover } from './PostThumb';

/**
 * The brand's Instagram profile grid for the month, in a phone frame: three columns, newest
 * first, the order the profile shows them. Repeated colours or layouts side by side show here
 * before they go out. `entries` come in feed order (calendarView `feedOrder`).
 */
export function FeedPreview({
  entries,
  details,
  brandName,
  monthLabel,
  onOpen,
}: {
  entries: CalendarEntry[];
  details: ReadonlyMap<string, PostDetail>;
  brandName: string;
  monthLabel: string;
  onOpen: (entry: CalendarEntry) => void;
}) {
  return (
    <section aria-labelledby="feed-preview-heading" className="w-full max-w-[20rem]">
      <h2 id="feed-preview-heading" className="mb-2 text-lg font-medium">
        Feed preview
      </h2>
      <p className="mb-2 text-sm text-slate-500">
        Instagram, {monthLabel}: approved, scheduled and published posts, newest first.
      </p>
      <div className="rounded-[2rem] border-4 border-slate-900 bg-white p-2 shadow-lg">
        <div className="mx-auto mb-2 h-1.5 w-16 rounded-full bg-slate-900" aria-hidden="true" />
        <p className="mb-2 px-1 text-sm font-semibold" aria-hidden="true">
          {brandName}
        </p>
        {entries.length === 0 ? (
          <p className="px-1 pb-6 text-sm text-slate-500">
            No approved Instagram posts this month yet.
          </p>
        ) : (
          <ol aria-label="Instagram grid, newest first" className="grid grid-cols-3 gap-0.5">
            {entries.map((entry, i) => (
              <li key={entry.post.id}>
                <button
                  type="button"
                  className="block w-full focus-visible:outline-2 focus-visible:outline-slate-900"
                  aria-label={`Post ${i + 1} of ${entries.length}, ${entry.post.status}: ${entry.topicTitle ?? entry.excerpt}`}
                  onClick={() => onOpen(entry)}
                >
                  <PostCover
                    entry={entry}
                    detail={details.get(entry.post.id)}
                    className="aspect-[3/4] w-full"
                  />
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
