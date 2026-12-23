import type { CalendarEntry, Platform, PostDetail } from '@social-autopilot/core';
import { renderFileUrl } from './api';
import { PENDING_TEXT, coverOf } from './calendarView';
import { platformName } from './platformNames';

/** The short mark and colour of each platform's badge (the name is its accessible label). */
const PLATFORM_MARK: Record<Platform, { mark: string; className: string }> = {
  instagram: { mark: 'IG', className: 'bg-pink-600 text-white' },
  facebook: { mark: 'f', className: 'bg-blue-600 text-white' },
  x: { mark: 'X', className: 'bg-black text-white' },
  youtube: { mark: '▶', className: 'bg-red-600 text-white' },
  linkedin: { mark: 'in', className: 'bg-sky-700 text-white' },
  tiktok: { mark: '♪', className: 'bg-slate-900 text-white' },
};

/** A small platform badge, labelled with the platform's name. */
export function PlatformIcon({ platform }: { platform: Platform }) {
  const { mark, className } = PLATFORM_MARK[platform];
  return (
    <span
      role="img"
      aria-label={platformName(platform)}
      title={platformName(platform)}
      className={`inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-0.5 text-[9px] leading-none font-bold ${className}`}
    >
      {mark}
    </span>
  );
}

/** Status ring colours, matching the calendar's status legend. */
export const STATUS_RING: Record<CalendarEntry['post']['status'], string> = {
  draft: 'border-slate-400',
  approved: 'border-sky-500',
  scheduled: 'border-emerald-500',
  published: 'border-violet-500',
  failed: 'border-red-500',
  rejected: 'border-amber-500',
};

/**
 * A post's cover: the first slide, the image or the video's first frame from its render, or a
 * placeholder that says why there is no picture (not rendered yet, rendering, failed, text post).
 * It is decorative: the button around it carries the post's label.
 */
export function PostCover({
  entry,
  detail,
  className = 'aspect-[4/5] w-full',
}: {
  entry: CalendarEntry;
  detail: PostDetail | undefined;
  className?: string;
}) {
  const cover = coverOf(detail);
  if (cover.kind === 'image' || cover.kind === 'video') {
    return (
      <span className={`relative block overflow-hidden rounded-sm bg-slate-200 ${className}`}>
        {cover.kind === 'video' ? (
          <video
            aria-hidden="true"
            tabIndex={-1}
            className="h-full w-full object-cover"
            // `#t=` makes the browser load and show a frame instead of a black box.
            src={`${renderFileUrl(cover.file.id)}#t=0.1`}
            preload="metadata"
            muted
            playsInline
            data-testid="cover-video"
          />
        ) : (
          <img
            alt=""
            loading="lazy"
            className="h-full w-full object-cover"
            src={renderFileUrl(cover.file.id)}
            data-testid="cover-image"
          />
        )}
        {cover.kind === 'video' && (
          <span
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 text-[10px] text-white drop-shadow"
          >
            ▶
          </span>
        )}
        {cover.kind === 'image' && cover.slides.length > 1 && (
          <span
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 rounded bg-black/60 px-1 text-[9px] text-white"
          >
            1/{cover.slides.length}
          </span>
        )}
      </span>
    );
  }
  const label = cover.kind === 'text' ? entry.excerpt || 'Text post' : PENDING_TEXT[cover.status];
  return (
    <span
      data-testid="cover-placeholder"
      className={`flex items-center justify-center overflow-hidden rounded-sm bg-slate-100 p-1 text-center text-[10px] leading-tight text-slate-600 ${className}`}
    >
      <span className="line-clamp-4">{detail ? label : 'Loading…'}</span>
    </span>
  );
}

/** The accessible name of a post on the calendar: platform, format, status, time and title. */
export function entryLabel(entry: CalendarEntry, time: string | null): string {
  return (
    `${platformName(entry.post.platform)} ${entry.post.format}, ${entry.post.status}` +
    (time ? ` at ${time}` : ', no time yet') +
    `: ${entry.topicTitle ?? entry.excerpt}` +
    (entry.blockingCount > 0 ? `, ${entry.blockingCount} blocking check(s)` : '') +
    (entry.publication &&
    entry.publication.status !== 'published' &&
    !(entry.publication.mode === 'manual' && entry.publication.status === 'queued')
      ? `, publishing ${entry.publication.status}`
      : '')
  );
}

/**
 * A post as a thumbnail in a calendar day: the cover with a status-coloured frame, the platform
 * badge, the time and the status in words (the colour is never the only signal).
 */
export function PostThumb({
  entry,
  detail,
  time,
  selected,
  statusClass,
}: {
  entry: CalendarEntry;
  detail: PostDetail | undefined;
  time: string | null;
  selected: boolean;
  /** The status chip's colours (the calendar legend's). */
  statusClass: string;
}) {
  return (
    <span
      className={`block overflow-hidden rounded border-2 bg-white ${STATUS_RING[entry.post.status]} ${selected ? 'outline-2 outline-offset-1 outline-slate-900' : ''}`}
    >
      <PostCover entry={entry} detail={detail} />
      <span className="flex items-center gap-1 px-0.5 py-0.5">
        <PlatformIcon platform={entry.post.platform} />
        {entry.blockingCount > 0 && (
          <span aria-hidden="true" className="text-[10px]">
            ⚠
          </span>
        )}
        <span className="truncate text-[10px] text-slate-700" aria-hidden="true">
          {time ?? ''}
        </span>
      </span>
      <span
        aria-hidden="true"
        className={`block truncate border-t px-0.5 text-[9px] leading-4 ${statusClass}`}
      >
        {entry.post.status}
      </span>
    </span>
  );
}
