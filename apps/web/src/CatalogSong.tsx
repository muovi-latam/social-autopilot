import { useEffect, useId, useState } from 'react';
import type { CatalogSong as Song, VersionSong } from '@social-autopilot/core';
import { CATALOG_SONG_LABEL } from '@social-autopilot/core';
import {
  fetchConnections,
  fetchVersionSong,
  removeVersionSong,
  searchCatalogSongs,
  setVersionSong,
} from './api';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const button = 'rounded border border-slate-300 px-3 py-1 disabled:opacity-50';

const length = (ms: number | null) => {
  if (ms === null) return '';
  const seconds = Math.round(ms / 1000);
  return ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/**
 * A song from Instagram's catalog for one version of a Reel (issue #46, part B), through the
 * company's own Meta app. The search shows what Meta returns as plain text; choosing one sends
 * only its id, and the server stores what Meta says about it. The song goes out with the Reel
 * only when Instagram posts through the API.
 */
export function CatalogSongPanel({
  postId,
  versionId,
  apiMode,
  reviewer,
  disabled,
}: {
  postId: string;
  versionId: string;
  apiMode: boolean;
  reviewer: string;
  disabled: boolean;
}) {
  const [song, setSong] = useState<VersionSong | null>(null);
  const [available, setAvailable] = useState<{ ok: boolean; reason: string | null } | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queryId = useId();

  useEffect(() => {
    const controller = new AbortController();
    fetchVersionSong(postId, versionId, controller.signal)
      .then(setSong)
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    fetchConnections(controller.signal)
      .then((view) => {
        const audio = view.connections.find((c) => c.platform === 'instagram')?.credential
          ?.catalogAudio;
        setAvailable(
          audio
            ? { ok: audio.available, reason: audio.reason }
            : { ok: false, reason: 'Connect Instagram through your own Meta app first.' },
        );
      })
      .catch(() => setAvailable({ ok: false, reason: null }));
    return () => controller.abort();
  }, [postId, versionId]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const by = reviewer.trim();

  return (
    <section aria-label="Instagram catalog song" className="space-y-2 rounded border p-3 text-sm">
      <h3 className="font-semibold">Song</h3>
      <p className="text-slate-600">{CATALOG_SONG_LABEL}.</p>
      {!apiMode && (
        <p className="text-slate-600">
          It goes out with the Reel only when Instagram posts through your own Meta app (API mode on
          the Connections page). Posting by hand, pick the song in Instagram.
        </p>
      )}
      {song ? (
        <p>
          <strong>{song.title}</strong>
          {song.artist ? ` · ${song.artist}` : ''}
          {length(song.durationMs)}{' '}
          <span className="text-slate-600">(chosen by {song.chosenBy})</span>{' '}
          <button
            type="button"
            className={button}
            disabled={busy || disabled || !by}
            onClick={() =>
              run(async () => {
                await removeVersionSong(postId, versionId, by);
                setSong(null);
              })
            }
          >
            Remove
          </button>
        </p>
      ) : (
        <p className="text-slate-600">No catalog song on this version.</p>
      )}
      {available && !available.ok && (
        <p className="text-amber-900">
          {available.reason ?? 'Catalog songs are not available right now.'}
        </p>
      )}
      {available?.ok && !disabled && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => setResults(await searchCatalogSongs(query)));
          }}
        >
          <label htmlFor={queryId} className="block">
            Search the catalog (empty: what is trending)
          </label>
          <div className="flex flex-wrap gap-2">
            <input
              id={queryId}
              className="w-64 rounded border border-slate-300 px-2 py-1"
              value={query}
              maxLength={100}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" className={button} disabled={busy}>
              Search
            </button>
          </div>
        </form>
      )}
      {results && (
        <ul className="space-y-1" aria-label="Songs found">
          {results.length === 0 && <li className="text-slate-600">No song found.</li>}
          {results.map((r) => (
            <li key={r.audioId} className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={button}
                disabled={busy || !by}
                onClick={() =>
                  run(async () => {
                    setSong(await setVersionSong(postId, versionId, r.audioId, by));
                    setResults(null);
                  })
                }
              >
                Use this song
              </button>
              <span>
                {r.title}
                {r.artist ? ` · ${r.artist}` : ''}
                {length(r.durationMs)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {!by && <p className="text-slate-600">Enter your name first to choose a song.</p>}
      {error && (
        <p role="alert" className="text-red-900">
          {error}
        </p>
      )}
    </section>
  );
}
