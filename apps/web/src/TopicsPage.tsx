import { useCallback, useEffect, useId, useState } from 'react';
import type {
  BrandInfo,
  PlanRun,
  PostFormat,
  SignalRef,
  Topic,
  TopicsResponse,
} from '@social-autopilot/core';
import { addDays, plannedTopicPayloadSchema, weekStartOf } from '@social-autopilot/core';
import { decideTopic, fetchTopics, runPlan, updateTopic } from './api';

const FORMATS: PostFormat[] = ['image', 'carousel', 'video', 'text'];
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
  | { kind: 'ready'; data: TopicsResponse };

/**
 * The week's proposed topics: a person approves, rejects (with a note) or edits each one before
 * anything is drafted. Each topic shows the signals it is based on.
 */
export function TopicsPage({ brand, onSpend }: { brand: BrandInfo | null; onSpend: () => void }) {
  const [weekStart, setWeekStart] = useState(() => addDays(weekStartOf(new Date()), 7));
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const [planning, setPlanning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const reviewerId = useId();

  const reload = useCallback(
    (signal?: AbortSignal) =>
      fetchTopics(weekStart, signal)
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

  const moveWeek = (days: number) => {
    setLoad({ kind: 'loading' });
    setWeekStart((w) => addDays(w, days));
  };

  const saveReviewer = (value: string) => {
    setReviewer(value);
    localStorage.setItem(REVIEWER_KEY, value);
  };

  const topics = load.kind === 'ready' ? load.data.topics : [];
  const hasProposed = topics.some((t) => t.status === 'proposed');

  const plan = async () => {
    if (
      hasProposed &&
      !window.confirm('Replace the proposed topics of this week? Decided topics are kept.')
    ) {
      return;
    }
    setPlanning(true);
    setActionError(null);
    try {
      await runPlan(weekStart, hasProposed);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setPlanning(false);
      onSpend();
      await reload();
    }
  };

  const replaceTopic = (topic: Topic) =>
    setLoad((current) =>
      current.kind === 'ready'
        ? {
            kind: 'ready',
            data: {
              ...current.data,
              topics: current.data.topics.map((t) => (t.id === topic.id ? topic : t)),
            },
          }
        : current,
    );

  return (
    <main className="mx-auto max-w-4xl p-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Topics</h1>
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
            Your name or e-mail (recorded with each decision)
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

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="rounded bg-slate-900 px-3 py-2 text-white disabled:opacity-50"
          disabled={planning}
          onClick={() => void plan()}
        >
          {planning
            ? 'Planning…'
            : hasProposed
              ? 'Plan again (replace proposed)'
              : 'Plan this week'}
        </button>
        <p className="text-sm text-slate-500">Runs the planner now; it costs model credit.</p>
      </div>

      {actionError && (
        <p role="alert" className="mb-4 rounded bg-red-50 p-3 text-red-800">
          {actionError}
        </p>
      )}
      {planning || (load.kind === 'ready' && load.data.latestRun?.status === 'running') ? (
        // A run in progress replaces the last run's outcome: an old "failed" is not this run.
        <p className="mb-4 rounded bg-slate-100 p-3 text-sm" role="status" aria-live="polite">
          Planning this week… The planner is running; its topics appear here when it finishes.
        </p>
      ) : (
        load.kind === 'ready' && load.data.latestRun && <RunStatus run={load.data.latestRun} />
      )}

      {load.kind === 'loading' && <p className="text-slate-500">Loading topics…</p>}
      {load.kind === 'error' && (
        <p role="alert" className="text-red-700">
          Could not load topics: {load.message}
        </p>
      )}
      {load.kind === 'ready' && topics.length === 0 && (
        <p className="text-slate-500">No topics for this week yet.</p>
      )}
      {load.kind === 'ready' && topics.length > 0 && (
        <ul className="space-y-4">
          {topics.map((topic) => (
            <li key={topic.id}>
              <TopicCard
                topic={topic}
                signals={load.data.signals}
                brand={brand}
                reviewer={reviewer}
                onChange={replaceTopic}
              />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

function RunStatus({ run }: { run: PlanRun }) {
  const when = new Date(run.finishedAt ?? run.startedAt).toLocaleString();
  if (run.status === 'refused' || run.status === 'failed') {
    return (
      <div role="alert" className="mb-4 rounded bg-amber-50 p-3 text-amber-900">
        <p className="font-medium">
          The last plan run {run.status === 'refused' ? 'was refused by the budget' : 'failed'} (
          {when}).
        </p>
        <p className="text-sm">{run.reason}</p>
      </div>
    );
  }
  return (
    <div className="mb-4 rounded bg-slate-100 p-3 text-sm" aria-live="polite">
      <p>
        Last plan run {run.status} ({when}): {run.topicsCreated} topics
        {run.topicsReplaced > 0 && `, replacing ${run.topicsReplaced}`}.
      </p>
      {run.rejectedTopics.length > 0 && (
        <details className="mt-1">
          <summary>{run.rejectedTopics.length} proposed topics were not kept</summary>
          <ul className="ml-5 list-disc">
            {run.rejectedTopics.map((t) => (
              <li key={t.title}>
                {t.title}: {t.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

interface CardProps {
  topic: Topic;
  signals: SignalRef[];
  brand: BrandInfo | null;
  reviewer: string;
  onChange: (topic: Topic) => void;
}

function TopicCard({ topic, signals, brand, reviewer, onChange }: CardProps) {
  const parsed = plannedTopicPayloadSchema.safeParse(topic.payload);
  const payload = parsed.success ? parsed.data : plannedTopicPayloadSchema.parse({});
  const cited = signals.filter((s) => topic.signalIds.includes(s.id));
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteId = useId();
  const proposed = topic.status === 'proposed';

  const act = async (action: () => Promise<Topic>) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await action());
      setEditing(false);
      setNote('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const decide = (decision: 'approved' | 'rejected') => {
    if (!reviewer.trim()) {
      setError('Enter your name or e-mail above first.');
      return;
    }
    void act(() =>
      decideTopic(topic.id, {
        decision,
        decidedBy: reviewer.trim(),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    );
  };

  return (
    <article
      aria-labelledby={`topic-${topic.id}`}
      className="rounded-lg border border-slate-200 bg-white p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id={`topic-${topic.id}`} className="text-lg font-semibold">
            {topic.title}
          </h2>
          <p className="text-sm text-slate-600">
            {dayLabel(topic.plannedFor)} · {topic.format} · {topic.audience ?? 'no audience'}
            {payload.platforms.length > 0 && ` · ${payload.platforms.join(', ')}`}
          </p>
        </div>
        <span className="rounded-full bg-slate-100 px-3 py-1 text-sm">{topic.status}</span>
      </div>

      {editing ? (
        <EditForm
          topic={topic}
          angle={payload.angle}
          brand={brand}
          busy={busy}
          onCancel={() => setEditing(false)}
          onSave={(patch) => void act(() => updateTopic(topic.id, patch))}
        />
      ) : (
        <>
          {payload.angle && <p className="mt-2">{payload.angle}</p>}
          {payload.whyNow && (
            <p className="mt-2 text-sm text-slate-600">
              <span className="font-medium">Why now:</span> {payload.whyNow}
            </p>
          )}
        </>
      )}

      {payload.flags.length > 0 && (
        <ul className="mt-3 space-y-1" aria-label="Flags">
          {payload.flags.map((flag) => (
            <li key={flag.code} className="rounded bg-amber-50 px-2 py-1 text-sm text-amber-900">
              ⚠ {flag.message}
            </li>
          ))}
        </ul>
      )}
      {payload.ruleViolations.length > 0 && (
        <ul className="mt-1 ml-5 list-disc text-sm text-amber-900" aria-label="Brand rules broken">
          {payload.ruleViolations.map((v, i) => (
            <li key={`${v.field}-${v.rule}-${i}`}>
              {v.field}: {v.message}
              {v.match && <> (“{v.match}”)</>}
            </li>
          ))}
        </ul>
      )}

      <section className="mt-3" aria-label="Signals">
        <h3 className="text-sm font-medium">Based on</h3>
        {cited.length === 0 ? (
          <p className="text-sm text-slate-500">No signal (evergreen topic).</p>
        ) : (
          <ul className="ml-5 list-disc text-sm">
            {cited.map((s) => (
              <li key={s.id}>
                {s.summary}{' '}
                <span className="text-slate-500">
                  ({s.source}, {new Date(s.observedAt).toLocaleDateString()})
                </span>
                {s.sourceUrl && (
                  <>
                    {' '}
                    <a
                      href={s.sourceUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="text-blue-700 underline"
                    >
                      source
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {!proposed && topic.decidedBy && (
        <p className="mt-3 text-sm text-slate-600">
          {topic.status} by {topic.decidedBy}
          {topic.decisionNote && <>: “{topic.decisionNote}”</>}
        </p>
      )}

      {proposed && !editing && (
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <button
            type="button"
            className="rounded bg-green-700 px-3 py-1.5 text-white disabled:opacity-50"
            disabled={busy}
            onClick={() => decide('approved')}
          >
            Approve
          </button>
          <div className="flex flex-col">
            <label htmlFor={noteId} className="text-sm">
              Note (why, for next week's plan)
            </label>
            <input
              id={noteId}
              className="rounded border border-slate-300 px-2 py-1"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="rounded border border-red-700 px-3 py-1.5 text-red-800 disabled:opacity-50"
            disabled={busy}
            onClick={() => decide('rejected')}
          >
            Reject
          </button>
          <button
            type="button"
            className="rounded border border-slate-300 px-3 py-1.5"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            Edit
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {error}
        </p>
      )}
    </article>
  );
}

interface EditProps {
  topic: Topic;
  angle: string;
  brand: BrandInfo | null;
  busy: boolean;
  onCancel: () => void;
  onSave: (patch: {
    title: string;
    angle: string;
    format: PostFormat;
    audience: string | null;
    plannedFor: string | null;
  }) => void;
}

function EditForm({ topic, angle, brand, busy, onCancel, onSave }: EditProps) {
  const [title, setTitle] = useState(topic.title);
  const [text, setText] = useState(angle);
  const [format, setFormat] = useState<PostFormat>(topic.format);
  const [audience, setAudience] = useState(topic.audience ?? '');
  const [day, setDay] = useState(topic.plannedFor ?? '');
  const id = useId();
  const days = Array.from({ length: 7 }, (_, i) => addDays(topic.weekStart, i));
  const field = 'rounded border border-slate-300 px-2 py-1';

  return (
    <form
      className="mt-3 grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          title: title.trim(),
          angle: text.trim(),
          format,
          audience: audience || null,
          plannedFor: day || null,
        });
      }}
    >
      <label className="grid gap-1 text-sm" htmlFor={`${id}-title`}>
        Title
        <input
          id={`${id}-title`}
          className={field}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
      </label>
      <label className="grid gap-1 text-sm" htmlFor={`${id}-angle`}>
        Angle
        <textarea
          id={`${id}-angle`}
          className={field}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          required
        />
      </label>
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1 text-sm" htmlFor={`${id}-format`}>
          Format
          <select
            id={`${id}-format`}
            className={field}
            value={format}
            onChange={(e) => setFormat(e.target.value as PostFormat)}
          >
            {FORMATS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm" htmlFor={`${id}-audience`}>
          Audience
          <select
            id={`${id}-audience`}
            className={field}
            value={audience}
            onChange={(e) => setAudience(e.target.value)}
          >
            <option value="">None</option>
            {(brand?.audiences ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.id}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm" htmlFor={`${id}-day`}>
          Day
          <select
            id={`${id}-day`}
            className={field}
            value={day}
            onChange={(e) => setDay(e.target.value)}
          >
            <option value="">No day</option>
            {days.map((d) => (
              <option key={d} value={d}>
                {dayLabel(d)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex gap-3">
        <button
          type="submit"
          className="rounded bg-slate-900 px-3 py-1.5 text-white disabled:opacity-50"
          disabled={busy}
        >
          Save
        </button>
        <button
          type="button"
          className="rounded border border-slate-300 px-3 py-1.5"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
