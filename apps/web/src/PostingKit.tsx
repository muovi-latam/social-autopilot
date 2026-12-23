import { useCallback, useEffect, useId, useState } from 'react';
import type {
  KitCopy,
  PostDetail,
  PostingHistoryResponse,
  PostingKit,
} from '@social-autopilot/core';
import { MANUAL_UNDO_WINDOW_MINUTES, zonedParts } from '@social-autopilot/core';
import {
  fetchKit,
  fetchPostingHistory,
  kitArchiveUrl,
  kitFileUrl,
  markNotPosted,
  markPosted,
  undoPosted,
} from './api';
import { MusicSuggestion } from './MusicSuggestion';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const button = 'rounded border border-slate-300 px-3 py-1 disabled:opacity-50';
const primary = 'rounded bg-slate-900 px-3 py-1 text-white disabled:opacity-50';

const EVENT_LABEL: Record<PostingHistoryResponse['events'][number]['kind'], string> = {
  posted: 'marked as posted',
  undone: 'undone',
  not_posted: 'marked as not posted',
};

const kb = (bytes: number) =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

/**
 * The "post it" kit (issue #13). Give it a `key` of the post's status and latest version, so it
 * reloads when the post moves on.
 * The files to download, each piece of text with its own copy
 * button, short tips, the platform's own compose page, and mark as posted / undo / not posted.
 */
export function PostingKitPanel({
  post,
  timeZone,
  reviewer,
  onChange,
}: {
  post: PostDetail;
  /** The brand's time zone: every time here is shown in it, like the rest of the page. */
  timeZone: string;
  reviewer: string;
  onChange: () => Promise<void>;
}) {
  const [kit, setKit] = useState<PostingKit | null>(null);
  const [history, setHistory] = useState<PostingHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const at = (instant: string) => {
    const parts = zonedParts(instant, timeZone);
    return `${parts.date} ${parts.time} ${timeZone}`;
  };

  const load = useCallback(
    (signal?: AbortSignal) =>
      Promise.all([fetchKit(post.id, signal), fetchPostingHistory(post.id, signal)])
        .then(([k, h]) => {
          setKit(k);
          setHistory(h);
        })
        .catch((e: unknown) => {
          if (!signal?.aborted) setError(errorText(e));
        }),
    [post.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      await onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!kit) {
    return error ? (
      <p role="alert" className="text-red-700">
        {error}
      </p>
    ) : null;
  }
  const current =
    post.publications.find((p) => p.status === 'published' && p.mode === 'manual') ?? null;

  return (
    <section aria-label="Post it by hand" className="space-y-3 rounded border border-slate-300 p-3">
      <h3 className="font-medium">Post it by hand</h3>
      {error && (
        <p role="alert" className="rounded bg-red-50 p-2 text-red-800">
          {error}
        </p>
      )}
      {!kit.ready && kit.notReadyReason && post.status !== 'published' && (
        <p className="text-amber-800">{kit.notReadyReason}</p>
      )}

      {kit.files.length > 0 && (
        <div>
          <p className="text-xs font-medium text-slate-600">Files</p>
          <ul className="space-y-1">
            {kit.files.map((file) => (
              <li key={file.fileId}>
                <a
                  className="underline"
                  href={kitFileUrl(post.id, file.fileId)}
                  download={file.name}
                >
                  {file.name}
                </a>{' '}
                <span className="text-xs text-slate-500">({kb(file.sizeBytes)})</span>
              </li>
            ))}
          </ul>
          {kit.archiveName && (
            <a
              className={`${button} mt-1 inline-block`}
              href={kitArchiveUrl(post.id)}
              download={kit.archiveName}
            >
              Download all ({kit.archiveName})
            </a>
          )}
        </div>
      )}

      <ul className="space-y-2" aria-label="Text to copy">
        {kit.copy.map((item) => (
          <CopyField key={item.id} item={item} />
        ))}
      </ul>

      {kit.music && <MusicSuggestion music={kit.music} />}

      {kit.tips.length > 0 && (
        <ul className="list-disc pl-5 text-slate-700" aria-label="Tips">
          {kit.tips.map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ul>
      )}

      {kit.compose && (
        <p>
          <a className="underline" href={kit.compose.url} target="_blank" rel="noopener noreferrer">
            {kit.compose.label}
          </a>
        </p>
      )}

      {post.status === 'published' && current ? (
        <div className="space-y-1">
          <p>
            Posted by <strong>{current.publishedBy}</strong>
            {current.publishedAt && ` on ${at(current.publishedAt)}`}
            {current.permalink && (
              <>
                {' · '}
                <a
                  className="underline"
                  href={current.permalink}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  see it
                </a>
              </>
            )}
          </p>
          {history?.undoUntil && (
            <ReasonForm
              label={`Undo (until ${zonedParts(history.undoUntil, timeZone).time} ${timeZone})`}
              submit="Undo"
              disabled={busy}
              onSubmit={(reason) => run(() => undoPosted(post.id, { by: reviewer.trim(), reason }))}
            />
          )}
        </div>
      ) : (
        kit.ready && (
          <>
            <MarkPostedForm
              defaultName={reviewer}
              domains={kit.permalinkDomains}
              disabled={busy}
              onSubmit={(postedBy, permalink) =>
                run(() =>
                  markPosted(post.id, {
                    versionId: kit.versionId,
                    postedBy,
                    ...(permalink ? { permalink } : {}),
                  }),
                )
              }
            />
            <ReasonForm
              label="Not posted…"
              submit="Mark as not posted"
              hint="It goes back to draft, off the schedule: approve it again to schedule it."
              disabled={busy}
              onSubmit={(reason) =>
                run(() => markNotPosted(post.id, { by: reviewer.trim(), reason }))
              }
            />
          </>
        )
      )}
      <p className="text-xs text-slate-500">
        Marking as posted can be undone for {MANUAL_UNDO_WINDOW_MINUTES} minutes.
      </p>
      {history && history.events.length > 0 && (
        <ul className="text-xs text-slate-600" aria-label="Posting history">
          {history.events.map((event) => (
            <li key={event.id}>
              {at(event.at)}: {EVENT_LABEL[event.kind]} by {event.by}
              {event.reason && ` (${event.reason})`}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CopyField({ item }: { item: KitCopy }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard
      .writeText(item.text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => setCopied(false));
  return (
    <li className="rounded border border-slate-200 p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-600">{item.label}</span>
        <button
          type="button"
          className={button}
          onClick={() => void copy()}
          aria-label={`Copy ${item.label}`}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="mt-1 whitespace-pre-wrap">{item.text}</p>
      <span className="sr-only" aria-live="polite">
        {copied ? `${item.label} copied` : ''}
      </span>
    </li>
  );
}

function MarkPostedForm({
  defaultName,
  domains,
  disabled,
  onSubmit,
}: {
  defaultName: string;
  domains: string[];
  disabled: boolean;
  onSubmit: (postedBy: string, permalink: string) => Promise<void>;
}) {
  const [name, setName] = useState(defaultName);
  const [permalink, setPermalink] = useState('');
  const nameId = useId();
  const linkId = useId();
  return (
    <form
      aria-label="Mark as posted"
      className="space-y-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) void onSubmit(name.trim(), permalink.trim());
      }}
    >
      <div className="flex flex-col">
        <label htmlFor={nameId}>Who posted it</label>
        <input
          id={nameId}
          className="rounded border border-slate-300 px-2 py-1"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </div>
      <div className="flex flex-col">
        <label htmlFor={linkId}>Link to the post (optional, on {domains.join(' or ')})</label>
        <input
          id={linkId}
          type="url"
          className="rounded border border-slate-300 px-2 py-1"
          value={permalink}
          onChange={(e) => setPermalink(e.target.value)}
          placeholder="https://"
        />
      </div>
      <button type="submit" className={primary} disabled={disabled || !name.trim()}>
        Mark as posted
      </button>
    </form>
  );
}

function ReasonForm({
  label,
  submit,
  hint,
  disabled,
  onSubmit,
}: {
  label: string;
  submit: string;
  hint?: string;
  disabled: boolean;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const id = useId();
  if (!open) {
    return (
      <button type="button" className={button} disabled={disabled} onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  }
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (reason.trim()) void onSubmit(reason.trim()).then(() => setOpen(false));
      }}
    >
      <label htmlFor={id}>Why (required)</label>
      <input
        id={id}
        className="rounded border border-slate-300 px-2 py-1"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        required
      />
      {hint && <p className="text-xs text-slate-500">{hint}</p>}
      <div className="flex gap-2">
        <button type="submit" className={button} disabled={disabled || !reason.trim()}>
          {submit}
        </button>
        <button type="button" className={button} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
