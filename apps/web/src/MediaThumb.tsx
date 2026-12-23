import type { MediaItem } from '@social-autopilot/core';
import { mediaFileUrl, mediaThumbUrl } from './api';

const SOURCE_LABEL: Record<MediaItem['source'], string> = {
  own: 'Own',
  stock_licensed: 'Licensed stock',
  ai_generated: 'AI-generated',
};

/** Where an item comes from; AI-generated items are always marked. */
export function SourceBadge({
  item,
}: {
  item: Pick<MediaItem, 'source' | 'aiProvider' | 'aiModel'>;
}) {
  const ai = item.source === 'ai_generated';
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs ${ai ? 'bg-violet-100 text-violet-900' : 'bg-slate-100 text-slate-700'}`}
      title={ai ? `${item.aiProvider ?? ''}/${item.aiModel ?? ''}` : undefined}
    >
      {SOURCE_LABEL[item.source]}
    </span>
  );
}

/** A library item's picture: its thumbnail, or the clip itself for a video. */
export function MediaThumb({
  id,
  kind,
  alt,
  hasThumbnail = true,
  className = 'h-32 w-full object-cover',
}: {
  id: string;
  kind: MediaItem['kind'];
  alt: string | null;
  hasThumbnail?: boolean;
  className?: string;
}) {
  if (kind === 'video' || !hasThumbnail) {
    return (
      <video
        className={`${className} bg-slate-900`}
        src={mediaFileUrl(id)}
        preload="metadata"
        muted
        controls
        aria-label={alt ?? 'Video'}
      />
    );
  }
  return (
    <img
      className={`${className} bg-slate-100`}
      src={mediaThumbUrl(id)}
      alt={alt ?? ''}
      loading="lazy"
    />
  );
}
