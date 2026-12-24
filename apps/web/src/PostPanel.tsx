import { useCallback, useEffect, useId, useState } from 'react';
import type {
  EditableContent,
  PostContent,
  PostDetail,
  Proposal,
  Slide,
  VersionCheck,
} from '@social-autopilot/core';
import { diffContent, zonedParts, zonedToUtc } from '@social-autopilot/core';
import {
  BlockedError,
  acceptProposal,
  approvePost,
  discardProposal,
  editPostContent,
  fetchPost,
  fetchProposals,
  rejectPost,
  requestProposal,
  retryPublish,
  schedulePost,
  unschedulePost,
} from './api';
import { CatalogSongPanel } from './CatalogSong';
import { platformName } from './platformNames';
import { PostingKitPanel } from './PostingKit';
import { RenderPreview } from './RenderPreview';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const button = 'rounded border border-slate-300 px-3 py-1 disabled:opacity-50';
const primary = 'rounded bg-slate-900 px-3 py-1 text-white disabled:opacity-50';
const THREAD_LINE = '\n---\n';

const SEVERITY_LABEL: Record<VersionCheck['severity'], string> = {
  error: 'Error',
  warning: 'Warning',
  info: 'Note',
};

type Busy = 'retry' | null | 'approve' | 'reject' | 'schedule' | 'edit' | 'propose' | 'decide';

/**
 * One post on the calendar: its render, every check of its latest version (blocking first), the
 * quality score, figure and quote acknowledgements, approve or reject, the schedule picker,
 * editing by hand, and an instruction that returns a proposal shown as a diff.
 */
export function PostPanel({
  postId,
  plannedFor = null,
  timeZone,
  reviewer,
  onClose,
  onChange,
}: {
  postId: string;
  /** The topic's planned day (YYYY-MM-DD): the schedule form starts there. */
  plannedFor?: string | null;
  timeZone: string;
  reviewer: string;
  onClose: () => void;
  onChange: () => Promise<void>;
}) {
  const [post, setPost] = useState<PostDetail | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [blocking, setBlocking] = useState<VersionCheck[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const [acks, setAcks] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState(false);
  const headingId = useId();

  const load = useCallback(
    (signal?: AbortSignal) =>
      Promise.all([fetchPost(postId, signal), fetchProposals(postId, signal)])
        .then(([detail, list]) => {
          setPost(detail);
          setProposals(list);
        })
        .catch((e: unknown) => {
          if (!signal?.aborted) setError(errorText(e));
        }),
    [postId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const latest = post?.versions.at(-1);
  const review = latest?.review ?? null;

  /** Runs an action with the reviewer's name; reloads the post and the calendar after it. */
  const act = async (kind: Exclude<Busy, null>, fn: (by: string) => Promise<unknown>) => {
    const by = reviewer.trim();
    if (!by) {
      setError('Enter your name above first: it is recorded with what you do.');
      return;
    }
    setBusy(kind);
    setError(null);
    setBlocking([]);
    try {
      await fn(by);
      await load();
      await onChange();
    } catch (e) {
      if (e instanceof BlockedError) setBlocking(e.blocking);
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  if (!post || !latest) {
    return (
      <aside className="rounded-lg border border-slate-200 bg-white p-4" aria-label="Post">
        {error ? (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        ) : (
          <p className="text-slate-500">Loading the post…</p>
        )}
      </aside>
    );
  }

  const checks = review?.checks ?? [];
  const groups: [string, VersionCheck[]][] = [
    ['Blocking approval', checks.filter((c) => c.blocking)],
    ['Warnings', checks.filter((c) => !c.blocking && c.severity !== 'info')],
    ['Notes', checks.filter((c) => !c.blocking && c.severity === 'info')],
  ];
  const blockingIds = new Set(checks.filter((c) => c.blocking).map((c) => c.id));
  const unacknowledgeable = checks.filter(
    (c) => c.blocking && !(c.acknowledgeable && acks.has(c.id)),
  );
  const canApprove = post.status === 'draft' && unacknowledgeable.length === 0;
  const schedulable = post.status === 'approved' || post.status === 'scheduled';
  const pending = proposals.filter((p) => p.status === 'proposed');

  return (
    <aside
      aria-labelledby={headingId}
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-4 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 id={headingId} className="text-lg font-semibold">
            {platformName(post.platform)} · {post.format}
          </h2>
          <p className="text-slate-600">
            Status <strong>{post.status}</strong> · version {latest.versionNumber} by{' '}
            {latest.createdBy}
            {post.scheduledAt && (
              <>
                {' '}
                · {zonedParts(post.scheduledAt, timeZone).date}{' '}
                {zonedParts(post.scheduledAt, timeZone).time}
              </>
            )}
          </p>
        </div>
        <button type="button" className={button} onClick={onClose}>
          Close
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded border border-red-200 bg-red-50 p-2 text-red-800">
          <p>{error}</p>
          {blocking.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {blocking.map((c) => (
                <li key={c.id}>
                  {c.code} ({c.location}): {c.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <PublicationView
        post={post}
        busy={busy !== null}
        onRetry={() => act('retry', (by) => retryPublish(post.id, by))}
      />

      {review && (
        <p>
          Quality score{' '}
          <strong className="text-base" aria-describedby={`${headingId}-score`}>
            {review.qualityScore}/100
          </strong>
          <span id={`${headingId}-score`} className="block text-xs text-slate-500">
            100 minus 20 per error and 6 per warning (at most 40 per kind of check); the hook costs
            (100 − its score) ÷ 5; checked figures, notes and the model’s opinion cost nothing.
          </span>
        </p>
      )}

      <RenderPreview post={post} version={latest} reviewer={reviewer} onChange={load} />
      <ContentView content={latest.content} />
      {post.publishMode === 'manual' &&
        ['approved', 'scheduled', 'published'].includes(post.status) && (
          <PostingKitPanel
            key={`${post.status}-${latest.id}`}
            post={post}
            timeZone={timeZone}
            reviewer={reviewer}
            onChange={async () => {
              await load();
              await onChange();
            }}
          />
        )}

      <section aria-label="Checks" className="space-y-3">
        {groups.map(([title, list]) =>
          list.length === 0 ? null : (
            <div key={title}>
              <h3 className="font-medium">
                {title} ({list.length})
              </h3>
              <ul className="mt-1 space-y-1">
                {list.map((check) => (
                  <li
                    key={check.id}
                    className={`rounded border p-2 ${check.blocking ? 'border-red-200 bg-red-50' : 'border-slate-200'}`}
                  >
                    <p>
                      <span className="font-medium">{SEVERITY_LABEL[check.severity]}</span> ·{' '}
                      {check.code} · {check.location}
                    </p>
                    <p>
                      {check.message}
                      {check.match ? `: “${check.match}”` : ''}
                    </p>
                    {check.acknowledgement && (
                      <p className="text-slate-600">
                        Checked by {check.acknowledgement.by} on{' '}
                        {new Date(check.acknowledgement.at).toLocaleString()}
                      </p>
                    )}
                    {check.acknowledgeable && !check.acknowledgement && (
                      <label className="mt-1 flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={acks.has(check.id)}
                          onChange={(e) => {
                            const next = new Set(acks);
                            if (e.target.checked) next.add(check.id);
                            else next.delete(check.id);
                            setAcks(next);
                          }}
                        />
                        {check.code === 'check_quote'
                          ? 'I checked this quote'
                          : 'I checked this figure'}
                      </label>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ),
        )}
      </section>

      <section aria-label="Approval" className="flex flex-wrap gap-2">
        <button
          type="button"
          className={primary}
          disabled={busy !== null || !canApprove}
          title={
            canApprove
              ? undefined
              : post.status !== 'draft'
                ? `The post is ${post.status}`
                : 'Blocking checks stand'
          }
          onClick={() =>
            act('approve', (by) =>
              approvePost(post.id, {
                versionId: latest.id,
                approvedBy: by,
                acknowledgements: [...acks].filter((id) => blockingIds.has(id)),
              }),
            )
          }
        >
          {busy === 'approve' ? 'Approving…' : `Approve version ${latest.versionNumber}`}
        </button>
        <RejectButton
          disabled={busy !== null || !['draft', 'approved', 'scheduled'].includes(post.status)}
          onReject={(note) =>
            act('reject', (by) => rejectPost(post.id, { versionId: latest.id, note, by }))
          }
        />
      </section>

      {heldOnPlatform(post) ? (
        <p className="text-sm text-emerald-900">{heldText(post.platform)}</p>
      ) : (
        <ScheduleForm
          key={post.scheduledAt ?? 'none'}
          timeZone={timeZone}
          scheduledAt={post.scheduledAt}
          plannedFor={plannedFor}
          disabled={busy !== null || !schedulable}
          onSchedule={(at) => act('schedule', () => schedulePost(post.id, at))}
          onUnschedule={
            post.status === 'scheduled'
              ? () => act('schedule', () => unschedulePost(post.id))
              : undefined
          }
        />
      )}

      {post.platform === 'instagram' && post.format === 'video' && (
        <CatalogSongPanel
          key={latest.id}
          postId={post.id}
          versionId={latest.id}
          apiMode={post.publishMode === 'api'}
          reviewer={reviewer}
          disabled={post.status === 'published'}
        />
      )}

      <section aria-label="Edit by hand">
        {editing ? (
          <EditForm
            key={latest.id}
            content={latest.content}
            isThread={post.platform === 'x'}
            busy={busy === 'edit'}
            onCancel={() => setEditing(false)}
            onSave={(content) =>
              act('edit', async (by) => {
                await editPostContent(post.id, { baseVersionId: latest.id, content, by });
                setEditing(false);
              })
            }
          />
        ) : (
          <EditByHandButton post={post} busy={busy !== null} onEdit={() => setEditing(true)} />
        )}
      </section>

      <InstructionForm
        busy={busy === 'propose'}
        disabled={busy !== null || post.status === 'published' || heldOnPlatform(post)}
        onPropose={(instruction) =>
          act('propose', async (by) => {
            const result = await requestProposal(post.id, { instruction, by });
            if (result.status !== 'proposed') {
              throw new Error(`No proposal (${result.status}): ${result.reason ?? ''}`);
            }
          })
        }
      />

      {pending.map((proposal) => (
        <ProposalView
          key={proposal.id}
          proposal={proposal}
          current={latest.content}
          disabled={busy !== null}
          onAccept={() => act('decide', (by) => acceptProposal(proposal.id, by))}
          onDiscard={() => act('decide', (by) => discardProposal(proposal.id, by))}
        />
      ))}
    </aside>
  );
}

function ContentView({ content }: { content: PostContent }) {
  return (
    <section aria-label="Latest version" className="space-y-2">
      {content.title && <p className="font-medium">{content.title}</p>}
      {content.thread && content.thread.length > 1 ? (
        <ol className="list-decimal space-y-1 pl-5">
          {content.thread.map((part, i) => (
            <li key={i} className="whitespace-pre-wrap">
              {part}
            </li>
          ))}
        </ol>
      ) : (
        <p className="whitespace-pre-wrap">{content.text}</p>
      )}
      {content.firstComment && (
        <p className="whitespace-pre-wrap">
          <span className="text-xs font-medium text-slate-600">First comment: </span>
          {content.firstComment}
        </p>
      )}
      {content.slides && (
        <ol className="list-decimal space-y-1 pl-5">
          {content.slides.map((slide, i) => (
            <li key={i}>
              <strong>{slide.headline}</strong> {slide.body}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function RejectButton({
  disabled,
  onReject,
}: {
  disabled: boolean;
  onReject: (note: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const id = useId();
  if (!open) {
    return (
      <button type="button" className={button} disabled={disabled} onClick={() => setOpen(true)}>
        Reject…
      </button>
    );
  }
  return (
    <form
      className="flex w-full flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (note.trim()) void onReject(note.trim()).then(() => setOpen(false));
      }}
    >
      <label htmlFor={id}>Why (required)</label>
      <input
        id={id}
        className="rounded border border-slate-300 px-2 py-1"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        required
      />
      <div className="flex gap-2">
        <button type="submit" className={button} disabled={disabled || !note.trim()}>
          Reject
        </button>
        <button type="button" className={button} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ScheduleForm({
  timeZone,
  scheduledAt,
  plannedFor,
  disabled,
  onSchedule,
  onUnschedule,
}: {
  timeZone: string;
  scheduledAt: string | null;
  plannedFor: string | null;
  disabled: boolean;
  onSchedule: (at: string) => Promise<void>;
  onUnschedule: (() => Promise<void>) | undefined;
}) {
  const now = zonedParts(scheduledAt ?? new Date(), timeZone);
  // A post with no time starts on its topic's planned day, unless that day has passed.
  const today = zonedParts(new Date(), timeZone).date;
  const [date, setDate] = useState(
    !scheduledAt && plannedFor && plannedFor >= today ? plannedFor : now.date,
  );
  const [time, setTime] = useState(scheduledAt ? now.time : '09:00');
  const dateId = useId();
  const timeId = useId();
  return (
    <form
      aria-label="Schedule"
      className="flex flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void onSchedule(zonedToUtc(date, time, timeZone));
      }}
    >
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
      <button type="submit" className={button} disabled={disabled}>
        {scheduledAt ? 'Move' : 'Schedule'}
      </button>
      {onUnschedule && (
        <button
          type="button"
          className={button}
          disabled={disabled}
          onClick={() => void onUnschedule()}
        >
          Unschedule
        </button>
      )}
      {disabled && !scheduledAt && (
        <p className="w-full text-xs text-slate-500">Approve the latest version to schedule it.</p>
      )}
    </form>
  );
}

/**
 * A post scheduled in the platform's own tool (issue #46) is held there with its approved
 * version: it is not moved or edited here (the database refuses it too, migration 0011).
 */
export const heldOnPlatform = (post: Pick<PostDetail, 'status' | 'scheduledElsewhere'>) =>
  !!post.scheduledElsewhere && post.status === 'scheduled';

export const heldText = (platform: string) =>
  `Scheduled on ${platformName(platform)}: it stays at that time. Undo "scheduled" or mark it as not posted in the kit below to move or edit it.`;

/** "Edit by hand", off for a published post and for one held on the platform, saying why. */
export function EditByHandButton({
  post,
  busy,
  onEdit,
}: {
  post: Pick<PostDetail, 'status' | 'scheduledElsewhere' | 'platform'>;
  busy: boolean;
  onEdit: () => void;
}) {
  const held = heldOnPlatform(post);
  const whyId = useId();
  return (
    <>
      <button
        type="button"
        className={button}
        disabled={busy || post.status === 'published' || held}
        aria-describedby={held ? whyId : undefined}
        onClick={onEdit}
      >
        Edit by hand
      </button>
      {held && (
        <p id={whyId} className="mt-1 text-xs text-slate-600">
          {heldText(post.platform)}
        </p>
      )}
    </>
  );
}

function EditForm({
  content,
  isThread,
  busy,
  onSave,
  onCancel,
}: {
  content: PostContent;
  isThread: boolean;
  busy: boolean;
  onSave: (content: EditableContent) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(
    content.thread && content.thread.length > 1 ? content.thread.join(THREAD_LINE) : content.text,
  );
  const [title, setTitle] = useState(content.title ?? '');
  const [slides, setSlides] = useState<Slide[]>(content.slides ?? []);
  const [overlay, setOverlay] = useState<Record<string, string>>(content.overlay ?? {});
  const textId = useId();
  const titleId = useId();

  const submit = () => {
    const change: EditableContent = { text };
    if (content.title !== undefined) change.title = title;
    if (content.slides) change.slides = slides;
    if (content.overlay) change.overlay = overlay;
    return onSave(change);
  };

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {content.title !== undefined && (
        <div className="flex flex-col">
          <label htmlFor={titleId}>Title</label>
          <input
            id={titleId}
            className="rounded border border-slate-300 px-2 py-1"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
      )}
      <div className="flex flex-col">
        <label htmlFor={textId}>
          Text{isThread ? ' (a line with --- starts the next post of the thread)' : ''}
        </label>
        <textarea
          id={textId}
          rows={6}
          className="rounded border border-slate-300 px-2 py-1"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {slides.map((slide, i) => (
        <fieldset key={i} className="rounded border border-slate-200 p-2">
          <legend>Slide {i + 1}</legend>
          <label className="flex flex-col">
            Headline
            <input
              className="rounded border border-slate-300 px-2 py-1"
              value={slide.headline}
              onChange={(e) =>
                setSlides(slides.map((s, j) => (j === i ? { ...s, headline: e.target.value } : s)))
              }
            />
          </label>
          <label className="flex flex-col">
            Body
            <input
              className="rounded border border-slate-300 px-2 py-1"
              value={slide.body}
              onChange={(e) =>
                setSlides(slides.map((s, j) => (j === i ? { ...s, body: e.target.value } : s)))
              }
            />
          </label>
        </fieldset>
      ))}
      {Object.entries(overlay).map(([key, value]) => (
        <label key={key} className="flex flex-col">
          Overlay: {key}
          <input
            className="rounded border border-slate-300 px-2 py-1"
            value={value}
            onChange={(e) => setOverlay({ ...overlay, [key]: e.target.value })}
          />
        </label>
      ))}
      <p className="text-xs text-slate-500">
        Saving writes a new version by you: the checks run again, it is rendered again, and an
        approved or scheduled post goes back to draft.
      </p>
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={busy}>
          {busy ? 'Saving…' : 'Save as a new version'}
        </button>
        <button type="button" className={button} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function InstructionForm({
  busy,
  disabled,
  onPropose,
}: {
  busy: boolean;
  disabled: boolean;
  onPropose: (instruction: string) => Promise<void>;
}) {
  const [instruction, setInstruction] = useState('');
  const id = useId();
  return (
    <form
      className="space-y-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (instruction.trim()) void onPropose(instruction.trim()).then(() => setInstruction(''));
      }}
    >
      <label htmlFor={id} className="font-medium">
        Change it by instruction
      </label>
      <textarea
        id={id}
        rows={2}
        className="w-full rounded border border-slate-300 px-2 py-1"
        placeholder="e.g. Shorter, and end with a question"
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
      />
      <p className="text-xs text-slate-500">
        The model writes a proposal (it uses the draft budget). Nothing changes until you accept it.
      </p>
      <button type="submit" className={button} disabled={disabled || !instruction.trim()}>
        {busy ? 'Asking…' : 'Ask for a proposal'}
      </button>
    </form>
  );
}

function ProposalView({
  proposal,
  current,
  disabled,
  onAccept,
  onDiscard,
}: {
  proposal: Proposal;
  current: PostContent;
  disabled: boolean;
  onAccept: () => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  const fields = diffContent(current, proposal.content).filter((f) => f.changed);
  return (
    <section
      aria-label={`Proposal: ${proposal.instruction}`}
      className="space-y-2 rounded border border-slate-300 p-3"
    >
      <p>
        <span className="font-medium">Proposal</span> for “{proposal.instruction}” (asked by{' '}
        {proposal.requestedBy}, on version {proposal.baseVersionNumber})
      </p>
      {proposal.stale && (
        <p role="note" className="text-amber-800">
          The post changed since: this proposal was made on an older version and cannot be accepted.
        </p>
      )}
      {fields.length === 0 && <p className="text-slate-500">No change to the text.</p>}
      {fields.map((field) => (
        <div key={field.label}>
          <p className="text-xs font-medium text-slate-600">{field.label}</p>
          <p className="whitespace-pre-wrap">
            {field.parts.map((part, i) =>
              part.op === 'same' ? (
                <span key={i}>{part.text}</span>
              ) : part.op === 'add' ? (
                <ins key={i} className="bg-emerald-100 no-underline">
                  <span className="sr-only">added: </span>
                  {part.text}
                </ins>
              ) : (
                <del key={i} className="bg-red-100">
                  <span className="sr-only">removed: </span>
                  {part.text}
                </del>
              ),
            )}
          </p>
        </div>
      ))}
      {proposal.checks.filter((c) => c.severity === 'error').length > 0 && (
        <p className="text-red-800">
          The proposal has {proposal.checks.filter((c) => c.severity === 'error').length} error(s):{' '}
          {proposal.checks
            .filter((c) => c.severity === 'error')
            .map((c) => c.message)
            .join('; ')}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          className={primary}
          disabled={disabled || proposal.stale}
          onClick={() => void onAccept()}
        >
          Accept as a new version
        </button>
        <button
          type="button"
          className={button}
          disabled={disabled}
          onClick={() => void onDiscard()}
        >
          Discard
        </button>
      </div>
    </section>
  );
}

/**
 * How the post went out (issue #12): the latest publication's status, attempts, permalink and
 * error, with a retry for a failed one.
 */
function PublicationView({
  post,
  busy,
  onRetry,
}: {
  post: PostDetail;
  busy: boolean;
  onRetry: () => void;
}) {
  // A manual publication is queued only after an undo: the post is waiting to be posted by hand
  // again, which the "Goes out by hand" line says better than "Publishing queued".
  const latest = post.publications[0];
  const publication =
    latest && !(latest.mode === 'manual' && latest.status === 'queued') ? latest : undefined;
  if (!publication) {
    if (post.status !== 'scheduled') return null;
    return (
      <p className="text-slate-600">
        Goes out{' '}
        {post.publishMode === 'api'
          ? 'through the platform API at its time'
          : 'by hand (manual mode)'}
        .
      </p>
    );
  }
  return (
    <section aria-label="Publishing" className="rounded border border-slate-200 p-2">
      <p>
        Publishing <strong>{publication.status}</strong> (
        {publication.mode === 'api' ? 'API' : 'by hand'})
        {publication.attempts > 0 && ` · ${publication.attempts} attempt(s)`}
        {publication.status === 'queued' &&
          publication.nextAttemptAt &&
          ` · next try ${new Date(publication.nextAttemptAt).toLocaleString()}`}
        {publication.publishedAt && ` · ${new Date(publication.publishedAt).toLocaleString()}`}
      </p>
      {publication.permalink && (
        <p>
          <a className="underline" href={publication.permalink} target="_blank" rel="noreferrer">
            View the post
          </a>
        </p>
      )}
      {publication.error && (
        <p role={publication.status === 'failed' ? 'alert' : undefined} className="text-red-800">
          {publication.error}
        </p>
      )}
      {publication.status === 'failed' && post.status === 'failed' && (
        <button
          type="button"
          disabled={busy}
          className="mt-1 rounded border border-slate-300 px-3 py-1"
          onClick={onRetry}
        >
          Retry publishing
        </button>
      )}
    </section>
  );
}
