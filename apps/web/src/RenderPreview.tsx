import { useState } from 'react';
import type { PostDetail, PostVersion, RenderCheck, RenderSet } from '@social-autopilot/core';
import { renderFileUrl, requestRender } from './api';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const usd = (value: number) =>
  value === 0 ? '$0' : value < 0.01 ? '< $0.01' : `$${value.toFixed(2)}`;

const STATUS_TEXT: Record<RenderSet['status'], string> = {
  queued: 'Queued: the worker renders it within a minute',
  rendering: 'Rendering…',
  done: 'Rendered',
  failed: 'Render failed',
};

const CHECK_LABEL: Partial<Record<RenderCheck['code'], string>> = {
  text_overflow: 'Text does not fit',
  missing_image: 'Picture missing',
  low_contrast: 'Low contrast',
  image_upscaled: 'Picture enlarged',
  missing_glyph: 'Missing characters',
  font_fallback: 'Font replaced',
  over_duration: 'Too long',
  media_unresolved: 'No picture',
  generation_refused: 'Generation refused',
  generation_failed: 'Generation failed',
  voice_skipped: 'Captions only',
};

/** The render of a version: its files, its status, its checks, its cost and "Render again". */
export function RenderPreview({
  post,
  version,
  reviewer,
  onChange,
}: {
  post: PostDetail;
  version: PostVersion & { renderCostUsd: number };
  reviewer: string;
  onChange: () => Promise<void>;
}) {
  const sets = post.renders.filter((s) => s.postVersionId === version.id);
  const latest = sets[0];
  const shown = sets.find((s) => s.status === 'done');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!version.content.mediaPlan?.templateId) return null;

  const again = async () => {
    if (!reviewer.trim()) {
      setError('Enter your name or e-mail above first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await requestRender(post.id, reviewer.trim());
      await onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const active = latest?.status === 'queued' || latest?.status === 'rendering';

  return (
    <section aria-label="Render" className="grid gap-2 rounded bg-slate-50 p-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium" aria-live="polite">
          {latest ? STATUS_TEXT[latest.status] : 'Not rendered yet'}
          {latest?.status === 'failed' && latest.reason && (
            <span className="font-normal text-red-800">: {latest.reason}</span>
          )}
        </p>
        <span className="text-xs text-slate-600" title="Generated media and voice for this version">
          Render cost {usd(version.renderCostUsd)}
        </span>
      </div>

      {shown && <RenderFiles set={shown} alt={altOf(version)} />}
      {shown?.aiBadge && (
        <p className="text-xs text-violet-900">
          Carries the AI label: a picture or clip in it is generated.
        </p>
      )}
      {shown && <RenderChecks checks={shown.checks} />}
      {latest && latest !== shown && latest.checks.length > 0 && (
        <RenderChecks checks={latest.checks} />
      )}

      {post.status !== 'published' && (
        <button
          type="button"
          className="justify-self-start rounded border border-slate-900 px-3 py-1 text-sm disabled:opacity-50"
          disabled={busy || active}
          onClick={() => void again()}
        >
          {busy ? 'Queuing…' : 'Render again'}
        </button>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}

const altOf = (version: PostVersion) =>
  version.content.mediaPlan?.slots.find((s) => s.alt)?.alt ?? version.content.text.slice(0, 120);

function RenderFiles({ set, alt }: { set: RenderSet; alt: string }) {
  const video = set.files.find((f) => f.kind === 'video');
  if (video) {
    return (
      <video
        controls
        preload="metadata"
        className="max-h-96 w-full rounded bg-black"
        src={renderFileUrl(video.id)}
        aria-label={`Rendered video, ${video.durationSeconds ?? 0} seconds${
          set.voice ? ', with voice' : ', captions only'
        }`}
      />
    );
  }
  const [only] = set.files;
  if (set.files.length === 1 && only) {
    return <img src={renderFileUrl(only.id)} alt={alt} className="w-full rounded border" />;
  }
  return (
    <ol className="flex snap-x gap-2 overflow-x-auto" aria-label="Rendered slides">
      {set.files.map((file) => (
        <li key={file.id} className="w-40 shrink-0 snap-start">
          <img
            src={renderFileUrl(file.id)}
            alt={`Slide ${file.index + 1} of ${set.files.length}`}
            className="w-full rounded border"
          />
        </li>
      ))}
    </ol>
  );
}

function RenderChecks({ checks }: { checks: RenderCheck[] }) {
  if (checks.length === 0) {
    return <p className="text-green-800">✓ No problems found in the render.</p>;
  }
  return (
    <ul className="space-y-1" aria-label="Render checks">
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
            {check.severity === 'error' ? 'Must fix' : 'Check'} (render):{' '}
            {CHECK_LABEL[check.code] ?? check.code}
          </span>{' '}
          ({check.where}) {check.message}
        </li>
      ))}
    </ul>
  );
}
