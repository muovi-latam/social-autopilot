import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { MediaItem } from '@social-autopilot/core';
import type { UploadFields } from './api';
import { deleteMedia, fetchMedia, updateMedia, uploadMedia } from './api';
import { MediaThumb, SourceBadge } from './MediaThumb';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const PAGE = 24;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const when = (iso: string) => new Date(iso).toLocaleString();

type Filter = 'all' | 'usable' | 'needs-consent';

/**
 * The brand's own photos and clips. Uploads are checked and cleaned on the server (the type is
 * read from the file; EXIF, GPS and device data are removed). An item showing people can go into
 * a post only once someone records that they agreed.
 */
export function LibraryPage() {
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [items, setItems] = useState<MediaItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reviewerId = useId();
  const searchId = useId();
  const filterId = useId();

  const load = useCallback(
    async (offset: number, signal?: AbortSignal) => {
      setLoading(true);
      try {
        const result = await fetchMedia(
          {
            q: query,
            limit: PAGE,
            offset,
            ...(filter === 'usable' ? { usable: 'true' as const } : {}),
            ...(filter === 'needs-consent' ? { usable: 'false' as const } : {}),
          },
          signal,
        );
        setItems((current) => (offset === 0 ? result.items : [...current, ...result.items]));
        setTotal(result.total);
        setError(null);
      } catch (e) {
        if (!signal?.aborted) setError(errorText(e));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [query, filter],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => void load(0, controller.signal), 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  const saveReviewer = (value: string) => {
    setReviewer(value);
    localStorage.setItem(REVIEWER_KEY, value);
  };

  const replace = (item: MediaItem) =>
    setItems((current) => current.map((i) => (i.id === item.id ? item : i)));
  const remove = (id: string) => {
    setItems((current) => current.filter((i) => i.id !== id));
    setTotal((t) => Math.max(0, t - 1));
  };

  return (
    <main className="mx-auto max-w-6xl p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Library</h1>
          <p className="text-sm text-slate-600">
            Your own photos and clips. Drafts use them before any AI picture.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor={reviewerId} className="text-sm font-medium">
            Your name or e-mail (recorded with uploads and consent)
          </label>
          <input
            id={reviewerId}
            className="rounded border border-slate-300 px-2 py-1"
            value={reviewer}
            onChange={(event) => saveReviewer(event.target.value)}
            autoComplete="email"
          />
        </div>
      </div>

      <Uploader reviewer={reviewer} onUploaded={() => void load(0)} />

      <div className="mt-6 flex flex-wrap items-end gap-4">
        <div className="flex flex-col">
          <label htmlFor={searchId} className="text-sm font-medium">
            Search tags, descriptions and alt text
          </label>
          <input
            id={searchId}
            className="rounded border border-slate-300 px-2 py-1"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="frozen pipe"
          />
        </div>
        <div className="flex flex-col">
          <label htmlFor={filterId} className="text-sm font-medium">
            Show
          </label>
          <select
            id={filterId}
            className="rounded border border-slate-300 px-2 py-1"
            value={filter}
            onChange={(e) => setFilter(e.target.value as Filter)}
          >
            <option value="all">Everything</option>
            <option value="usable">Ready to use</option>
            <option value="needs-consent">Needs consent</option>
          </select>
        </div>
        <p className="text-sm text-slate-500" aria-live="polite">
          {loading ? 'Loading…' : `${total} item(s)`}
        </p>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-red-700">
          Could not load the library: {error}
        </p>
      )}

      <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Library items">
        {items.map((item) => (
          <li key={item.id}>
            <MediaCard item={item} reviewer={reviewer} onChange={replace} onDelete={remove} />
          </li>
        ))}
      </ul>
      {items.length < total && (
        <button
          type="button"
          className="mt-4 rounded border border-slate-300 px-3 py-1.5 disabled:opacity-50"
          disabled={loading}
          onClick={() => void load(items.length)}
        >
          Show more
        </button>
      )}
    </main>
  );
}

function Uploader({ reviewer, onUploaded }: { reviewer: string; onUploaded: () => void }) {
  const [tags, setTags] = useState('');
  const [alt, setAlt] = useState('');
  const [source, setSource] = useState<'own' | 'stock_licensed'>('own');
  const [peopleVisible, setPeopleVisible] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<{ kind: 'ok' | 'error'; text: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();

  const send = async (files: File[]) => {
    if (files.length === 0) return;
    if (!reviewer.trim()) {
      setMessages([{ kind: 'error', text: 'Enter your name or e-mail above first.' }]);
      return;
    }
    setBusy(true);
    const results: { kind: 'ok' | 'error'; text: string }[] = [];
    for (const file of files) {
      const fields: UploadFields = {
        uploadedBy: reviewer.trim(),
        tags,
        alt,
        source,
        peopleVisible,
      };
      try {
        const { duplicate } = await uploadMedia(file, fields);
        results.push({
          kind: 'ok',
          text: duplicate ? `${file.name}: already in the library` : `${file.name}: added`,
        });
      } catch (e) {
        results.push({ kind: 'error', text: `${file.name}: ${errorText(e)}` });
      }
    }
    setMessages(results);
    setBusy(false);
    if (input.current) input.current.value = '';
    onUploaded();
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="rounded-lg border border-slate-200 bg-white p-4"
    >
      <h2 id={`${id}-title`} className="font-semibold">
        Add photos and clips
      </h2>
      <div
        className={`mt-3 rounded border-2 border-dashed p-6 text-center ${dragging ? 'border-slate-900 bg-slate-50' : 'border-slate-300'}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void send([...e.dataTransfer.files]);
        }}
      >
        <p>Drop JPEG, PNG, WebP or HEIC photos, or MP4 or MOV clips, here</p>
        <label htmlFor={`${id}-file`} className="mt-2 inline-block cursor-pointer underline">
          or choose files
        </label>
        <input
          id={`${id}-file`}
          ref={input}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,video/mp4,video/quicktime"
          className="sr-only"
          disabled={busy}
          onChange={(e) => void send([...(e.target.files ?? [])])}
        />
        {busy && <p aria-live="polite">Uploading…</p>}
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Tags for these files (comma-separated)</span>
          <input
            className="rounded border border-slate-300 px-2 py-1"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="frozen pipe, winter"
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Alt text</span>
          <input
            className="rounded border border-slate-300 px-2 py-1"
            value={alt}
            onChange={(e) => setAlt(e.target.value)}
            placeholder="Frost on a copper pipe by an outside wall"
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Source</span>
          <select
            className="rounded border border-slate-300 px-2 py-1"
            value={source}
            onChange={(e) => setSource(e.target.value as 'own' | 'stock_licensed')}
          >
            <option value="own">Our own</option>
            <option value="stock_licensed">Licensed stock</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={peopleVisible}
            onChange={(e) => setPeopleVisible(e.target.checked)}
          />
          People can be recognised (consent is recorded after the upload)
        </label>
      </div>
      {messages.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm" aria-live="polite">
          {messages.map((m, i) => (
            <li key={i} className={m.kind === 'error' ? 'text-red-700' : 'text-green-800'}>
              {m.text}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MediaCard({
  item,
  reviewer,
  onChange,
  onDelete,
}: {
  item: MediaItem;
  reviewer: string;
  onChange: (item: MediaItem) => void;
  onDelete: (id: string) => void;
}) {
  const [tags, setTags] = useState(item.tags.join(', '));
  const [alt, setAlt] = useState(item.alt ?? '');
  const [scope, setScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const id = useId();

  const patch = async (body: Parameters<typeof updateMedia>[1]) => {
    setBusy(true);
    setMessage(null);
    try {
      const { item: updated, postsSentBackToDraft } = await updateMedia(item.id, body);
      onChange(updated);
      if (postsSentBackToDraft.length > 0) {
        setMessage({
          kind: 'info',
          text: `${postsSentBackToDraft.length} approved or scheduled post(s) using it went back to draft.`,
        });
      }
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const recordConsent = () => {
    if (!reviewer.trim()) {
      setMessage({ kind: 'error', text: 'Enter your name or e-mail above first.' });
      return;
    }
    void patch({ consent: { recordedBy: reviewer.trim(), scope: scope.trim() || null } });
  };

  const remove = async () => {
    if (!window.confirm('Remove this item from the library? Posts already using it keep it.'))
      return;
    setBusy(true);
    try {
      await deleteMedia(item.id);
      onDelete(item.id);
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) });
      setBusy(false);
    }
  };

  const size =
    item.width && item.height
      ? `${item.width}×${item.height}${item.durationSeconds !== null ? ` · ${item.durationSeconds.toFixed(1)} s` : ''}`
      : item.kind;

  return (
    <article
      aria-labelledby={`${id}-title`}
      className="flex h-full flex-col overflow-hidden rounded-lg border border-slate-200 bg-white"
    >
      <MediaThumb
        id={item.id}
        kind={item.kind}
        alt={item.alt}
        hasThumbnail={item.hasThumbnail}
        className="h-48 w-full object-cover"
      />
      <div className="grid gap-2 p-3 text-sm">
        <div className="flex items-center justify-between gap-2">
          <h3 id={`${id}-title`} className="truncate font-medium">
            {item.tags.join(', ') || 'Untagged'}
          </h3>
          <SourceBadge item={item} />
        </div>
        <p className="text-xs text-slate-500">
          {size} · added by {item.uploadedBy} on {when(item.createdAt)}
        </p>

        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={item.peopleVisible}
            disabled={busy}
            onChange={(e) => void patch({ peopleVisible: e.target.checked })}
          />
          People can be recognised
        </label>
        {item.peopleVisible &&
          (item.consent ? (
            <div className="rounded bg-green-50 p-2 text-green-900">
              <p>
                Consent recorded by {item.consent.recordedBy} on {when(item.consent.recordedAt)}
                {item.consent.scope && <> ({item.consent.scope})</>}.
              </p>
              <button
                type="button"
                className="mt-1 text-xs underline disabled:opacity-50"
                disabled={busy}
                onClick={() => void patch({ consent: null })}
              >
                Withdraw consent
              </button>
            </div>
          ) : (
            <div className="grid gap-1 rounded bg-amber-50 p-2 text-amber-900">
              <p className="font-medium">Not usable in posts until consent is recorded.</p>
              <label className="grid gap-1">
                <span>What they agreed to (optional)</span>
                <input
                  className="rounded border border-amber-300 px-2 py-1"
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  placeholder="Social posts, 2026"
                />
              </label>
              <button
                type="button"
                className="justify-self-start rounded border border-amber-900 px-2 py-0.5 disabled:opacity-50"
                disabled={busy}
                onClick={recordConsent}
              >
                Record consent
              </button>
            </div>
          ))}

        <form
          className="grid gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            void patch({ tags: tags.split(','), alt: alt.trim() || null });
          }}
        >
          <label className="grid gap-1">
            <span className="font-medium">Tags</span>
            <input
              className="rounded border border-slate-300 px-2 py-1"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </label>
          <label className="grid gap-1">
            <span className="font-medium">Alt text</span>
            <input
              className="rounded border border-slate-300 px-2 py-1"
              value={alt}
              onChange={(e) => setAlt(e.target.value)}
            />
          </label>
          <div className="flex justify-between gap-2">
            <button
              type="submit"
              className="rounded border border-slate-900 px-2 py-0.5 disabled:opacity-50"
              disabled={busy}
            >
              Save
            </button>
            <button
              type="button"
              className="text-red-700 underline disabled:opacity-50"
              disabled={busy}
              onClick={() => void remove()}
            >
              Remove
            </button>
          </div>
        </form>
        {message && (
          <p
            role={message.kind === 'error' ? 'alert' : 'status'}
            className={message.kind === 'error' ? 'text-red-700' : 'text-slate-700'}
          >
            {message.text}
          </p>
        )}
      </div>
    </article>
  );
}
