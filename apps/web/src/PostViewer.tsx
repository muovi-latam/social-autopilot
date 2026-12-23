import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { CalendarEntry, PostDetail } from '@social-autopilot/core';
import { renderFileUrl } from './api';
import { PENDING_TEXT, coverOf, swipeTarget, trapTarget, viewerKey } from './calendarView';
import { platformName } from './platformNames';
import { PlatformIcon } from './PostThumb';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';

/** Keys the focused element uses itself: a video seeks with the arrows. */
const ownsArrows = (target: EventTarget) =>
  target instanceof HTMLElement && target.matches('video, input, select, textarea');

export interface ViewerPost {
  entry: CalendarEntry;
  detail: PostDetail | undefined;
}

/**
 * A post full size, in a modal: the slides (arrow keys, Home/End, swipe or the buttons), the
 * rendered video with its sound (controls, never autoplayed), and the text of each platform's
 * post of the same topic. Focus stays in the dialog; Esc or "Close" returns it to the post.
 */
export function PostViewer({
  posts,
  initialPostId,
  onClose,
  onReview,
}: {
  /** The post opened and its siblings (same topic, other platforms). */
  posts: ViewerPost[];
  initialPostId: string;
  onClose: () => void;
  /** Opens the post panel (checks, approval, schedule) for a post. */
  onReview: (postId: string) => void;
}) {
  const [postId, setPostId] = useState(initialPostId);
  const [slide, setSlide] = useState(0);
  const dialog = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const headingId = useId();
  const textId = useId();

  const current = posts.find((p) => p.entry.post.id === postId) ?? posts[0];
  const cover = coverOf(current?.detail);
  const slides = cover.kind === 'image' ? cover.slides : [];
  const count = slides.length;
  const index = Math.min(slide, Math.max(count - 1, 0));

  // Focus moves into the dialog when it opens and back to where it was when it closes.
  useEffect(() => {
    const before = document.activeElement;
    dialog.current?.focus();
    return () => {
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);

  if (!current) return null;
  const { entry, detail } = current;
  const latest = detail?.versions.at(-1);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      const focusable = Array.from(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
      const at = focusable.indexOf(document.activeElement as HTMLElement);
      const target = trapTarget(at, focusable.length, e.shiftKey);
      if (target !== null) {
        e.preventDefault();
        focusable[target]?.focus();
      }
      return;
    }
    if (e.key !== 'Escape' && ownsArrows(e.target)) return;
    const action = viewerKey(e.key, index, count);
    if (!action) return;
    e.preventDefault();
    if (action.kind === 'close') onClose();
    else setSlide(action.index);
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const from = start.current;
    start.current = null;
    if (from) setSlide(swipeTarget(e.clientX - from.x, e.clientY - from.y, index, count));
  };

  const text = latest
    ? [latest.content.title, latest.content.thread?.join('\n\n---\n\n') ?? latest.content.text]
        .filter(Boolean)
        .join('\n\n')
    : entry.excerpt;

  const navButton = 'rounded-full bg-white/90 px-3 py-1 text-lg shadow disabled:opacity-30';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-2 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={textId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex max-h-full w-full max-w-4xl flex-col overflow-y-auto rounded-lg bg-white outline-none md:flex-row"
      >
        <div
          className="relative flex min-h-48 touch-pan-y items-center justify-center bg-slate-900 md:w-3/5"
          onPointerDown={(e) => {
            start.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={onPointerUp}
        >
          {cover.kind === 'video' && (
            <video
              controls
              playsInline
              preload="metadata"
              className="max-h-[70vh] w-full"
              src={renderFileUrl(cover.file.id)}
              aria-label={`Rendered video, ${cover.file.durationSeconds ?? 0} seconds`}
            />
          )}
          {cover.kind === 'image' && slides[index] && (
            <img
              src={renderFileUrl(slides[index].id)}
              alt={
                count > 1
                  ? `Slide ${index + 1} of ${count}`
                  : (latest?.content.mediaPlan?.slots.find((s) => s.alt)?.alt ?? 'Rendered image')
              }
              className="max-h-[70vh] w-full object-contain select-none"
              draggable={false}
            />
          )}
          {(cover.kind === 'pending' || cover.kind === 'text') && (
            <p className="p-6 text-center text-sm text-slate-200">
              {cover.kind === 'text'
                ? 'A text post: nothing to render.'
                : detail
                  ? PENDING_TEXT[cover.status]
                  : 'Loading…'}
            </p>
          )}
          {count > 1 && (
            <>
              <button
                type="button"
                className={`${navButton} absolute left-2`}
                onClick={() => setSlide(Math.max(index - 1, 0))}
                disabled={index === 0}
                aria-label="Previous slide"
              >
                ‹
              </button>
              <button
                type="button"
                className={`${navButton} absolute right-2`}
                onClick={() => setSlide(Math.min(index + 1, count - 1))}
                disabled={index === count - 1}
                aria-label="Next slide"
              >
                ›
              </button>
              <p
                aria-live="polite"
                className="absolute bottom-2 rounded bg-black/60 px-2 text-xs text-white"
              >
                Slide {index + 1} of {count}
              </p>
            </>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-3 p-4">
          <div className="flex items-start justify-between gap-2">
            <h2 id={headingId} className="text-lg font-semibold break-words">
              {entry.topicTitle ?? entry.excerpt}
            </h2>
            <button
              type="button"
              className="shrink-0 rounded border border-slate-300 px-2 py-1 text-sm"
              onClick={onClose}
            >
              Close
            </button>
          </div>
          {posts.length > 1 && (
            <div role="group" aria-label="Platform" className="flex flex-wrap gap-1">
              {posts.map((p) => (
                <button
                  key={p.entry.post.id}
                  type="button"
                  aria-pressed={p.entry.post.id === entry.post.id}
                  onClick={() => {
                    setPostId(p.entry.post.id);
                    setSlide(0);
                  }}
                  className={`flex items-center gap-1 rounded border px-2 py-0.5 text-sm ${p.entry.post.id === entry.post.id ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300'}`}
                >
                  <PlatformIcon platform={p.entry.post.platform} />
                  {platformName(p.entry.post.platform)}
                </button>
              ))}
            </div>
          )}
          <p className="text-sm text-slate-600">
            {platformName(entry.post.platform)} {entry.post.format}, {entry.post.status}
          </p>
          <div id={textId} className="text-sm break-words whitespace-pre-wrap">
            {text}
          </div>
          <button
            type="button"
            className="mt-auto self-start rounded bg-slate-900 px-3 py-1 text-sm text-white"
            onClick={() => onReview(entry.post.id)}
          >
            Review, approve or schedule
          </button>
        </div>
      </div>
    </div>
  );
}
