import { useEffect, useId, useState } from 'react';
import type { MediaItem, MediaKind } from '@social-autopilot/core';
import { fetchMedia } from './api';
import { MediaThumb, SourceBadge } from './MediaThumb';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Pick a usable library item (consent recorded where people are visible, not deleted), found
 * by words in its tags, description and alt text.
 */
export function MediaPicker({
  initialQuery,
  kind,
  busy,
  onPick,
  onCancel,
}: {
  initialQuery: string;
  kind?: MediaKind;
  busy: boolean;
  onPick: (item: MediaItem) => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchMedia({ q: query, kind, usable: 'true', limit: 24 }, controller.signal)
        .then((r) => {
          setItems(r.items);
          setError(null);
        })
        .catch((e: unknown) => {
          if (!controller.signal.aborted) setError(errorText(e));
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, kind]);

  return (
    <div className="mt-2 grid gap-2 rounded border border-slate-300 bg-slate-50 p-2">
      <label htmlFor={`${id}-q`} className="text-xs font-medium">
        Find a library item (usable ones only)
      </label>
      <div className="flex gap-2">
        <input
          id={`${id}-q`}
          className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="frozen pipe"
        />
        <button
          type="button"
          className="rounded border border-slate-300 px-2 text-sm"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {items && items.length === 0 && <p className="text-sm text-slate-500">Nothing matches.</p>}
      {items && items.length > 0 && (
        <ul className="grid grid-cols-3 gap-2" aria-label="Library items">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="block w-full rounded border border-slate-200 bg-white text-left disabled:opacity-50"
                disabled={busy}
                onClick={() => onPick(item)}
                aria-label={`Use ${item.alt ?? (item.tags.join(', ') || 'this item')}`}
              >
                <MediaThumb
                  id={item.id}
                  kind={item.kind}
                  alt={item.alt}
                  hasThumbnail={item.hasThumbnail}
                  className="h-20 w-full object-cover"
                />
                <span className="flex items-center justify-between gap-1 p-1 text-xs">
                  <span className="truncate">{item.tags.join(', ') || 'untagged'}</span>
                  <SourceBadge item={item} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
