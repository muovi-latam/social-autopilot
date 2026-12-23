import { useCallback, useEffect, useId, useState } from 'react';
import type {
  MediaSlotPlan,
  DraftCheck,
  DraftRun,
  DraftTopic,
  DraftsResponse,
  PostDetail,
  SignalRef,
} from '@social-autopilot/core';
import {
  addDays,
  draftCheckBlocking,
  plannedTopicPayloadSchema,
  reviewSummary,
  weekStartOf,
} from '@social-autopilot/core';
import { draftTopic, fetchDrafts, redraftPost, swapSlotMedia } from './api';
import { MediaPicker } from './MediaPicker';
import { MediaThumb } from './MediaThumb';
import { MusicSuggestion } from './MusicSuggestion';
import { RenderPreview } from './RenderPreview';
import { PLATFORM_NAMES } from './platformNames';

const REVIEWER_KEY = 'social-autopilot.reviewer';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const dayLabel = (date: string | null) =>
  date
    ? new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
        weekday: 'long',
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      })
    : 'No day';

type Load =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: DraftsResponse };

/**
 * The week's drafts: each approved topic with its platform drafts side by side, their checks,
 * and a box to ask for a new version in plain words. Nothing here posts anything.
 */
export function DraftsPage({ onSpend }: { onSpend: () => void }) {
  const [weekStart, setWeekStart] = useState(() => addDays(weekStartOf(new Date()), 7));
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const reviewerId = useId();

  const reload = useCallback(
    (signal?: AbortSignal) =>
      fetchDrafts(weekStart, signal)
        .then((data) => setLoad({ kind: 'ready', data }))
        .catch((error: unknown) => {
          if (!signal?.aborted) setLoad({ kind: 'error', message: errorText(error) });
        }),
    [weekStart],
  );

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  // While a render is queued or running, look again every 10 seconds.
  const rendering =
    load.kind === 'ready' &&
    load.data.topics.some((t) =>
      t.posts.some((p) => p.renders.some((r) => r.status === 'queued' || r.status === 'rendering')),
    );
  useEffect(() => {
    if (!rendering) return;
    const timer = setInterval(() => void reload(), 10_000);
    return () => clearInterval(timer);
  }, [rendering, reload]);

  const moveWeek = (days: number) => {
    setLoad({ kind: 'loading' });
    setWeekStart((w) => addDays(w, days));
  };

  const saveReviewer = (value: string) => {
    setReviewer(value);
    localStorage.setItem(REVIEWER_KEY, value);
  };

  const afterChange = async () => {
    onSpend();
    await reload();
  };

  return (
    <main className="mx-auto max-w-6xl p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Drafts</h1>
          <div className="mt-2 flex items-center gap-2" role="group" aria-label="Week">
            <button
              type="button"
              className="rounded border border-slate-300 px-2 py-1"
              onClick={() => moveWeek(-7)}
            >
              ← Previous week
            </button>
            <p className="min-w-56 text-center" aria-live="polite">
              {dayLabel(weekStart)} – {dayLabel(addDays(weekStart, 6))}
            </p>
            <button
              type="button"
              className="rounded border border-slate-300 px-2 py-1"
              onClick={() => moveWeek(7)}
            >
              Next week →
            </button>
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor={reviewerId} className="text-sm font-medium">
            Your name or e-mail (recorded with each request)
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

      {load.kind === 'loading' && <p className="text-slate-500">Loading drafts…</p>}
      {load.kind === 'error' && (
        <p role="alert" className="text-red-700">
          Could not load drafts: {load.message}
        </p>
      )}
      {load.kind === 'ready' && load.data.topics.length === 0 && (
        <p className="text-slate-500">
          No approved topics this week. Approve topics on the Topics page; drafts follow within a
          minute.
        </p>
      )}
      {load.kind === 'ready' && load.data.topics.length > 0 && (
        <ul className="space-y-6">
          {load.data.topics.map((item) => (
            <li key={item.topic.id}>
              <TopicDrafts
                item={item}
                signals={load.data.signals}
                reviewer={reviewer}
                onChange={afterChange}
              />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

interface TopicDraftsProps {
  item: DraftTopic;
  signals: SignalRef[];
  reviewer: string;
  onChange: () => Promise<void>;
}

function TopicDrafts({ item, signals, reviewer, onChange }: TopicDraftsProps) {
  const { topic, posts, latestRun } = item;
  const payload = plannedTopicPayloadSchema.safeParse(topic.payload);
  const platforms = payload.success ? payload.data.platforms : [];
  const missing = platforms.filter((p) => !posts.some((post) => post.platform === p));
  const cited = signals.filter((s) => topic.signalIds.includes(s.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = latestRun?.status === 'running';

  const draftNow = async () => {
    setBusy(true);
    setError(null);
    try {
      await draftTopic(topic.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      await onChange();
    }
  };

  return (
    <article
      aria-labelledby={`drafts-${topic.id}`}
      className="rounded-lg border border-slate-200 bg-white p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id={`drafts-${topic.id}`} className="text-lg font-semibold">
            {topic.title}
          </h2>
          <p className="text-sm text-slate-600">
            {dayLabel(topic.plannedFor)} · {topic.format} · {topic.audience ?? 'no audience'}
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-sm">{topic.status}</span>
      </div>

      {latestRun && <RunStatus run={latestRun} />}

      {cited.length > 0 && (
        <details className="mt-2 text-sm">
          <summary>Based on {cited.length} signal(s): figures must come from these</summary>
          <ul className="ml-5 list-disc">
            {cited.map((s) => (
              <li key={s.id}>{s.summary}</li>
            ))}
          </ul>
        </details>
      )}

      {(posts.length === 0 || missing.length > 0) && !running && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="rounded bg-slate-900 px-3 py-1.5 text-white disabled:opacity-50"
            disabled={busy}
            onClick={() => void draftNow()}
          >
            {busy
              ? 'Drafting…'
              : posts.length === 0
                ? 'Draft now'
                : `Draft the missing ${missing.map((p) => PLATFORM_NAMES[p] ?? p).join(', ')}`}
          </button>
          <p className="text-sm text-slate-500">Costs model credit.</p>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {error}
        </p>
      )}

      {posts.length > 0 && (
        <ul className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Platform drafts">
          {posts.map((post) => (
            <li key={post.id}>
              <PostDraft post={post} reviewer={reviewer} onChange={onChange} />
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function RunStatus({ run }: { run: DraftRun }) {
  const when = new Date(run.finishedAt ?? run.startedAt).toLocaleString();
  const what = run.kind === 'redraft' ? 'redraft' : 'draft run';
  if (run.status === 'running') {
    return (
      <p className="mt-2 rounded bg-slate-100 p-2 text-sm" aria-live="polite">
        Drafting now (started {when})…
      </p>
    );
  }
  if (run.status === 'succeeded') return null;
  const label =
    run.status === 'refused'
      ? 'was refused by the budget'
      : run.status === 'partial'
        ? 'drafted only some platforms'
        : 'failed';
  return (
    <div role="alert" className="mt-2 rounded bg-amber-50 p-3 text-sm text-amber-900">
      <p className="font-medium">
        The last {what} {label} ({when}).
      </p>
      {run.reason && <p>{run.reason}</p>}
    </div>
  );
}

function PostDraft({
  post,
  reviewer,
  onChange,
}: {
  post: PostDetail;
  reviewer: string;
  onChange: () => Promise<void>;
}) {
  const latest = post.versions.at(-1);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const id = useId();

  const redraft = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reviewer.trim()) {
      setMessage({ kind: 'error', text: 'Enter your name or e-mail above first.' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const { run } = await redraftPost(post.id, {
        instruction: instruction.trim(),
        requestedBy: reviewer.trim(),
      });
      if (run.status === 'succeeded') {
        setInstruction('');
        await onChange();
      } else {
        setMessage({ kind: 'error', text: `Not redrafted (${run.status}): ${run.reason ?? ''}` });
        await onChange();
      }
    } catch (e) {
      setMessage({ kind: 'error', text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={`post-${post.id}`}
      className="flex h-full flex-col gap-3 rounded border border-slate-200 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={`post-${post.id}`} className="font-semibold">
          {PLATFORM_NAMES[post.platform] ?? post.platform}{' '}
          <span className="font-normal text-slate-500">· {post.format}</span>
        </h3>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs">
          {post.status} · v{latest?.versionNumber ?? 0}
        </span>
      </div>

      {latest && (
        <RenderPreview post={post} version={latest} reviewer={reviewer} onChange={onChange} />
      )}
      {latest ? (
        <VersionBody version={latest} post={post} reviewer={reviewer} onChange={onChange} />
      ) : (
        <p className="text-slate-500">No version.</p>
      )}

      <form className="mt-auto grid gap-2" onSubmit={(e) => void redraft(e)}>
        <label htmlFor={`${id}-instruction`} className="text-sm font-medium">
          Ask for a new version
        </label>
        <textarea
          id={`${id}-instruction`}
          className="rounded border border-slate-300 px-2 py-1 text-sm"
          rows={2}
          placeholder="Make the hook shorter"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          required
          maxLength={1000}
        />
        <button
          type="submit"
          className="justify-self-start rounded border border-slate-900 px-3 py-1 text-sm disabled:opacity-50"
          disabled={busy || !instruction.trim() || post.status === 'published'}
        >
          {busy ? 'Redrafting…' : 'Redraft'}
        </button>
        {post.status === 'approved' && (
          <p className="text-xs text-slate-500">A new version sends this post back to draft.</p>
        )}
        {message && (
          <p
            role={message.kind === 'error' ? 'alert' : 'status'}
            className={message.kind === 'error' ? 'text-sm text-red-700' : 'text-sm'}
          >
            {message.text}
          </p>
        )}
      </form>

      {post.versions.length > 1 && (
        <details className="text-sm">
          <summary>Version history ({post.versions.length})</summary>
          <ol className="mt-2 space-y-3">
            {[...post.versions].reverse().map((version) => (
              <li key={version.id} className="border-l-2 border-slate-200 pl-2">
                <p className="font-medium">
                  v{version.versionNumber} · {new Date(version.createdAt).toLocaleString()} ·{' '}
                  {version.createdBy}
                  {version.generation?.requestedBy && ` for ${version.generation.requestedBy}`}
                </p>
                {version.instruction && <p className="italic">“{version.instruction}”</p>}
                {version.approvals.map((a) => (
                  <p key={a.id} className="text-slate-600">
                    {a.decision} by {a.approver}
                  </p>
                ))}
                <p className="whitespace-pre-wrap text-slate-700">{version.content.text}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

interface SlotActions {
  post: PostDetail;
  reviewer: string;
  onChange: () => Promise<void>;
}

/**
 * Puts a library item in one slot: a new version by the reviewer (no model call). Returns an
 * error message, or null.
 */
async function swap(actions: SlotActions, slotIndex: number, mediaId: string) {
  if (!actions.reviewer.trim()) return 'Enter your name or e-mail above first.';
  try {
    await swapSlotMedia(actions.post.id, {
      slotIndex,
      mediaId,
      requestedBy: actions.reviewer.trim(),
    });
    await actions.onChange();
    return null;
  } catch (e) {
    return errorText(e);
  }
}

type DetailVersion = PostDetail['versions'][number];

/**
 * The verdict line of a version: over every check of its review (drafting, render, media, the
 * model's) when the server sent one, otherwise over the drafting checks it has.
 */
function VersionSummary({ version }: { version: DetailVersion }) {
  const checks =
    version.review?.checks ??
    version.checks.map((c) => ({
      blocking: draftCheckBlocking(c) !== 'never',
      severity: c.severity,
    }));
  const summary = reviewSummary(checks);
  const tone =
    summary.blocking > 0
      ? 'text-red-800'
      : summary.warnings > 0
        ? 'text-amber-900'
        : 'text-green-800';
  return (
    <p className={`font-medium ${tone}`}>
      {summary.blocking === 0 && summary.warnings === 0 ? '✓ ' : ''}
      {summary.text}
    </p>
  );
}

function VersionBody({ version, ...actions }: { version: DetailVersion } & SlotActions) {
  const { content } = version;
  const plan = content.mediaPlan;
  return (
    <div className="grid gap-2 text-sm">
      {content.title && (
        <p>
          <span className="font-medium">Title:</span> {content.title}
        </p>
      )}
      {content.thread && content.thread.length > 1 ? (
        <ol className="ml-5 list-decimal space-y-1" aria-label="Thread">
          {content.thread.map((part, i) => (
            <li key={i} className="whitespace-pre-wrap">
              {part}
            </li>
          ))}
        </ol>
      ) : (
        <p className="whitespace-pre-wrap">{content.text}</p>
      )}
      {content.slides && content.slides.length > 0 && (
        <ol className="ml-5 list-decimal space-y-1" aria-label="Slides">
          {content.slides.map((slide, i) => (
            <li key={i}>
              <span className="font-medium">{slide.headline}</span>
              {slide.body && <> — {slide.body}</>}
            </li>
          ))}
        </ol>
      )}
      {content.music && <MusicSuggestion music={content.music} />}
      {plan && (
        <div>
          <p className="font-medium">Media plan: {plan.templateId ?? 'text only'}</p>
          {!plan.templateId && plan.slots.some((slot) => slot.source !== 'none') && (
            <p className="text-amber-900">
              No template fits this platform, so these pictures are never rendered: the post goes
              out as text. Ask for a new version to drop them.
            </p>
          )}
          {plan.slots.length > 0 && (
            <ul className="mt-1 space-y-2">
              {plan.slots.map((slot, i) => (
                <li key={`${slot.slot}-${i}`}>
                  <MediaSlot slot={slot} index={i} {...actions} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <Checks checks={version.checks} slots={plan?.slots ?? []} {...actions} />
      <VersionSummary version={version} />
    </div>
  );
}

/** One media slot: the library photo in it (with a swap), or what will fill it. */
function MediaSlot({
  slot,
  index,
  ...actions
}: { slot: MediaSlotPlan; index: number } & SlotActions) {
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = actions.post.status !== 'published' && slot.source !== 'none';

  const pick = async (mediaId: string) => {
    setBusy(true);
    setError(await swap(actions, index, mediaId));
    setBusy(false);
    setPicking(false);
  };

  return (
    <div className="flex gap-2">
      {slot.resolved && (
        <MediaThumb
          id={slot.resolved.mediaId}
          kind={slot.resolved.kind}
          alt={slot.alt}
          className="h-16 w-16 shrink-0 rounded object-cover"
        />
      )}
      <div className="min-w-0 flex-1">
        <p>
          <span className="font-medium">{slot.slot}:</span>{' '}
          {slot.resolved
            ? `library ${slot.resolved.kind}${
                slot.resolved.source === 'ai_generated'
                  ? ' (AI-generated, needs the disclosure)'
                  : ''
              }, ${
                slot.resolved.chosenBy === 'drafter'
                  ? `matched “${slot.query ?? ''}”`
                  : `picked by ${slot.resolved.chosenBy}`
              }`
            : slot.source === 'library'
              ? `own photo wanted, “${slot.query ?? ''}”: no library match yet`
              : slot.source === 'generate'
                ? `AI-generated, “${slot.prompt ?? ''}”`
                : 'no picture'}
        </p>
        {slot.alt && <p className="text-slate-500">Alt: {slot.alt}</p>}
        {editable && !picking && (
          <button type="button" className="text-xs underline" onClick={() => setPicking(true)}>
            {slot.resolved
              ? 'Swap'
              : slot.source === 'generate'
                ? 'Use a library photo instead'
                : 'Pick from the library'}
          </button>
        )}
        {picking && (
          <MediaPicker
            initialQuery={slot.query ?? slot.prompt ?? ''}
            {...(actions.post.format === 'video' ? {} : { kind: 'image' as const })}
            busy={busy}
            onPick={(item) => void pick(item.id)}
            onCancel={() => setPicking(false)}
          />
        )}
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

const CHECK_LABEL: Partial<Record<DraftCheck['code'], string>> = {
  check_figure: 'Check figure',
  check_quote: 'Check quote',
  missing_disclosure: 'Missing disclosure',
  unneeded_disclosure: 'AI label without AI media',
  brand_rule: 'Brand rule',
  placeholder: 'Placeholder',
  no_library_match: 'No library match',
  library_suggestion: 'Real photo available',
};

function Checks({
  checks,
  slots,
  ...actions
}: { checks: DraftCheck[]; slots: MediaSlotPlan[] } & SlotActions) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The slot a media check is about (`where` is "<slot> media"). */
  const slotIndexOf = (check: DraftCheck) =>
    slots.findIndex((s) => `${s.slot} media` === check.where);
  const applySuggestion = async (check: DraftCheck) => {
    const index = slotIndexOf(check);
    if (index < 0 || !check.mediaId) return;
    setBusy(true);
    setError(await swap(actions, index, check.mediaId));
    setBusy(false);
  };

  // The verdict over every check is VersionSummary's: an empty list here says nothing about
  // the render or the review.
  if (checks.length === 0) return null;
  return (
    <ul className="space-y-1" aria-label="Checks">
      {checks.map((check, i) => (
        <li
          key={`${check.code}-${check.where}-${i}`}
          className={
            check.severity === 'error'
              ? 'rounded bg-red-50 px-2 py-1 text-red-900'
              : 'rounded bg-amber-50 px-2 py-1 text-amber-900'
          }
        >
          <span className="font-medium">
            {check.severity === 'error' ? 'Must fix' : 'Check'}:{' '}
            {CHECK_LABEL[check.code] ?? check.code}
          </span>{' '}
          ({check.where}) {check.message}
          {check.match && <> “{check.match}”</>}
          {check.code === 'library_suggestion' &&
            check.mediaId &&
            slotIndexOf(check) >= 0 &&
            actions.post.status !== 'published' && (
              <span className="mt-1 flex items-center gap-2">
                <MediaThumb
                  id={check.mediaId}
                  kind="image"
                  alt={null}
                  className="h-12 w-12 rounded object-cover"
                />
                <button
                  type="button"
                  className="rounded border border-amber-900 px-2 py-0.5 text-xs disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void applySuggestion(check)}
                >
                  Use this photo
                </button>
              </span>
            )}
        </li>
      ))}
      {error && (
        <li role="alert" className="text-red-700">
          {error}
        </li>
      )}
    </ul>
  );
}
