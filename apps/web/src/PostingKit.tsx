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
  markScheduled,
  undoPosted,
  undoScheduled,
} from './api';
import { MusicSuggestion } from './MusicSuggestion';
import { platformName } from './platformNames';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const button = 'rounded border border-slate-300 px-3 py-1 disabled:opacity-50';
const primary = 'rounded bg-slate-900 px-3 py-1 text-white disabled:opacity-50';

const EVENT_LABEL: Record<PostingHistoryResponse['events'][number]['kind'], string> = {
  posted: 'marked as posted',
  undone: 'undone',
  not_posted: 'marked as not posted',
  scheduled: 'marked as scheduled on the platform',
  unscheduled: 'schedule undone',
};

const kb = (bytes: number) =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

/**
 * The "post it" kit (issue #13). Give it a `key` of the post's status and latest version, so it
 * reloads when the post moves on.
 * The files to download, each piece of text with its own copy
 * button, short tips, "Open in <platform>" (issue #46: copies the text, downloads the files and
 * opens the platform's own page in a new tab), and mark as posted / scheduled / undo / not
 * posted. A post scheduled on the platform asks, once its time came, to confirm it with its link.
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
  // The clock "to confirm" is judged by, moved on every 30 seconds.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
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
  const elsewhere = kit.scheduledElsewhere;
  const toConfirm = !!elsewhere && Date.parse(elsewhere.scheduledFor) <= now;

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

      <OpenInPlatform postId={post.id} kit={kit} />

      {kit.tips.length > 0 && (
        <ul className="list-disc pl-5 text-slate-700" aria-label="Tips">
          {kit.tips.map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ul>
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
            {elsewhere && (
              <div
                className={`space-y-1 rounded border p-2 ${toConfirm ? 'border-amber-300 bg-amber-50' : 'border-emerald-300 bg-emerald-50'}`}
              >
                <p>
                  Scheduled on {platformName(kit.platform)} for{' '}
                  <strong>{at(elsewhere.scheduledFor)}</strong> (marked by {elsewhere.by})
                </p>
                {toConfirm && (
                  <p className="font-medium text-amber-900">
                    Its time came: check it is up, then confirm it with its link below.
                  </p>
                )}
                {history?.scheduleUndoUntil && (
                  <ReasonForm
                    label={`Undo "scheduled" (until ${zonedParts(history.scheduleUndoUntil, timeZone).time} ${timeZone})`}
                    submit="Undo"
                    disabled={busy}
                    onSubmit={(reason) =>
                      run(() => undoScheduled(post.id, { by: reviewer.trim(), reason }))
                    }
                  />
                )}
              </div>
            )}
            {kit.canSchedule && (
              <MarkScheduledForm
                defaultName={reviewer}
                platform={platformName(kit.platform)}
                timeZone={timeZone}
                defaultAt={kit.scheduledAt}
                disabled={busy}
                onSubmit={(scheduledBy, date, time) =>
                  run(() =>
                    markScheduled(post.id, { versionId: kit.versionId, scheduledBy, date, time }),
                  )
                }
              />
            )}
            <MarkPostedForm
              title={elsewhere ? 'Confirm it is posted' : 'Mark as posted'}
              linkHint={elsewhere ? 'paste the link of the post' : undefined}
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
        Marking as posted or as scheduled can be undone for {MANUAL_UNDO_WINDOW_MINUTES} minutes.
      </p>
      {history && history.events.length > 0 && (
        <ul className="text-xs text-slate-600" aria-label="Posting history">
          {history.events.map((event) => (
            <li key={event.id}>
              {at(event.at)}: {EVENT_LABEL[event.kind]} by {event.by}
              {event.scheduledFor && ` for ${at(event.scheduledFor)}`}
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
  title,
  linkHint,
  defaultName,
  domains,
  disabled,
  onSubmit,
}: {
  title: string;
  linkHint?: string | undefined;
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
      aria-label={title}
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
        <label htmlFor={linkId}>
          Link to the post ({linkHint ?? 'optional'}, on {domains.join(' or ')})
        </label>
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
        {title}
      </button>
    </form>
  );
}

/** Today's date and a time an hour from now, in the brand's time zone (the form's defaults). */
function defaultsFor(defaultAt: string | null, timeZone: string) {
  const at =
    defaultAt && Date.parse(defaultAt) > Date.now()
      ? defaultAt
      : new Date(Date.now() + 3_600_000).toISOString();
  return zonedParts(at, timeZone);
}

/**
 * "Mark as scheduled": the date and time the person set in the platform's own tool, in the
 * brand's time zone. Collapsed until asked for.
 */
function MarkScheduledForm({
  defaultName,
  platform,
  timeZone,
  defaultAt,
  disabled,
  onSubmit,
}: {
  defaultName: string;
  platform: string;
  timeZone: string;
  defaultAt: string | null;
  disabled: boolean;
  onSubmit: (scheduledBy: string, date: string, time: string) => Promise<void>;
}) {
  const [initial] = useState(() => defaultsFor(defaultAt, timeZone));
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(defaultName);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const nameId = useId();
  const dateId = useId();
  const timeId = useId();
  if (!open) {
    return (
      <button type="button" className={button} disabled={disabled} onClick={() => setOpen(true)}>
        Mark as scheduled on {platform}…
      </button>
    );
  }
  return (
    <form
      aria-label="Mark as scheduled"
      className="space-y-1 rounded border border-slate-200 p-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && date && time) {
          void onSubmit(name.trim(), date, time).then(() => setOpen(false));
        }
      }}
    >
      <p className="text-xs text-slate-600">
        The time you set on {platform}, in {timeZone}. At that time this page asks you to confirm it
        with the link.
      </p>
      <div className="flex flex-wrap gap-2">
        <div className="flex flex-col">
          <label htmlFor={dateId}>Date</label>
          <input
            id={dateId}
            type="date"
            className="rounded border border-slate-300 px-2 py-1"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
        </div>
        <div className="flex flex-col">
          <label htmlFor={timeId}>Time ({timeZone})</label>
          <input
            id={timeId}
            type="time"
            className="rounded border border-slate-300 px-2 py-1"
            value={time}
            onChange={(e) => setTime(e.target.value)}
            required
          />
        </div>
      </div>
      <div className="flex flex-col">
        <label htmlFor={nameId}>Who scheduled it</label>
        <input
          id={nameId}
          className="rounded border border-slate-300 px-2 py-1"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </div>
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={disabled || !name.trim()}>
          Mark as scheduled
        </button>
        <button type="button" className={button} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Starts a download of `href` as `name` (same origin, so the name is kept). */
function download(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * "Open in <platform>": copies the main text, downloads the files (the zip when there are
 * several) and opens the platform's own page in a new tab, all from the one click (browsers
 * allow a new tab and the clipboard only then). Says what it did. For an X thread, part 1 is
 * in the address and on the clipboard; "Copy part 2 of N" and on copy the next part each time.
 * Videos with a music suggestion show it right here, where the sound is picked.
 */
function OpenInPlatform({ postId, kit }: { postId: string; kit: PostingKit }) {
  const [said, setSaid] = useState('');
  const parts = kit.copy.filter((c) => c.part);
  const [nextPart, setNextPart] = useState(1);
  const first = kit.copy.find((c) => c.id === kit.open.copyId) ?? null;
  const platform = platformName(kit.platform);

  const filesSaid = () => {
    if (kit.archiveName) {
      download(kitArchiveUrl(postId), kit.archiveName);
      return ` Downloading ${kit.archiveName}.`;
    }
    const only = kit.files[0];
    if (only) {
      download(kitFileUrl(postId, only.fileId), only.name);
      return ` Downloading ${only.name}.`;
    }
    return '';
  };

  const open = () => {
    const copying = first ? navigator.clipboard.writeText(first.text) : Promise.resolve();
    const files = filesSaid();
    window.open(kit.open.url, '_blank', 'noopener,noreferrer');
    setNextPart(parts.length > 1 ? 2 : 1);
    const where = kit.open.prefilled
      ? `${platform} opened in a new tab with the text filled in.`
      : `${platform} opened in a new tab.`;
    void copying
      .then(() =>
        setSaid(
          `${first ? `${first.label} copied to the clipboard: paste it there. ` : ''}${where}${files}`,
        ),
      )
      .catch(() => setSaid(`${where}${files} Could not copy the text: use the Copy buttons.`));
  };

  const copyNext = () => {
    const part = parts[nextPart - 1];
    if (!part) return;
    void navigator.clipboard
      .writeText(part.text)
      .then(() => {
        setSaid(`${part.label} copied: reply to your previous post with it.`);
        setNextPart(nextPart + 1);
      })
      .catch(() => setSaid(`Could not copy ${part.label}: use its Copy button.`));
  };

  return (
    <div className="space-y-2 rounded border border-slate-200 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={primary} onClick={open}>
          {kit.open.label}
        </button>
        {parts.length > 1 && nextPart > 1 && nextPart <= parts.length && (
          <button type="button" className={button} onClick={copyNext}>
            Copy part {nextPart} of {parts.length}
          </button>
        )}
      </div>
      {kit.open.note && <p className="text-xs text-slate-600">{kit.open.note}</p>}
      <p role="status" aria-live="polite" className="min-h-5 text-sm text-emerald-800">
        {said}
      </p>
      {kit.music && <MusicSuggestion music={kit.music} note={kit.musicNote} />}
    </div>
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
