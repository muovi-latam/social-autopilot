import type { CatalogSong } from '@social-autopilot/core';
import type { GraphClient } from './graph.js';

/**
 * Instagram's catalog songs through Meta's Audio API (issue #46, part B).
 *
 * Checked on 2026-12-23 against
 * https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api:
 * - Search: `GET /ig_audio` with `audio_type` (`original_sound` or `music`, required),
 *   `user_id` (required: the Instagram professional account), `search_query` (optional; "if no
 *   search query is provided, trending audio is returned") and `access_token`. The answer is an
 *   `audio` array whose items have `audio_id`, `title`, `display_artist`, `duration_in_ms`,
 *   `audio_type`, `cover_artwork_thumbnail_uri`, `download_url`, `is_ads_eligible`,
 *   `on_platform_audio_preview_link`. No paging is documented.
 * - One song: `GET /<ig-audio-id>` with `user_id` and `access_token`.
 * - Attaching it: the Reel's container (`POST /<IG_ID>/media`, `media_type=REELS`) takes
 *   `audio_configuration={"audio_id": "…", "audio_volume": 1–100, "video_volume": 1–100}`;
 *   only `audio_id` is required, both volumes default to 100. See publish.ts.
 * - Requirements: "A valid User access token", `instagram_basic` and
 *   `instagram_content_publish` "granted via Facebook Login"; an Instagram Business or Creator
 *   account with a connected Facebook Page. "It is not supported on the Instagram API with
 *   Instagram Login." "This API returns audio that has been authorized for third party use",
 *   so what the search finds may differ from the songs the Instagram app shows.
 *
 * Everything the search returns is data from Meta: only these four fields are kept, as plain
 * text, and nothing in them is ever followed as an instruction or loaded as a URL.
 */

interface AudioRow {
  audio_id?: unknown;
  title?: unknown;
  display_artist?: unknown;
  duration_in_ms?: unknown;
}

const AUDIO_ID = /^[A-Za-z0-9_-]{1,64}$/;
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

export function toCatalogSong(row: AudioRow): CatalogSong | null {
  const audioId = typeof row.audio_id === 'number' ? String(row.audio_id) : text(row.audio_id, 64);
  if (!audioId || !AUDIO_ID.test(audioId)) return null;
  const duration =
    typeof row.duration_in_ms === 'number' && Number.isFinite(row.duration_in_ms)
      ? Math.max(0, Math.round(row.duration_in_ms))
      : null;
  return {
    audioId,
    title: text(row.title, 300) ?? audioId,
    artist: text(row.display_artist, 300),
    durationMs: duration,
  };
}

export const SEARCH_RESULTS_MAX = 25;

export async function searchCatalogSongs(
  graph: GraphClient,
  input: { igUserId: string; userToken: string; query: string },
): Promise<CatalogSong[]> {
  const query = input.query.trim().slice(0, 100);
  const body = await graph.get<{ audio?: AudioRow[] }>(
    'ig_audio',
    {
      audio_type: 'music',
      user_id: input.igUserId,
      ...(query ? { search_query: query } : {}),
    },
    input.userToken,
  );
  const songs: CatalogSong[] = [];
  for (const row of Array.isArray(body.audio) ? body.audio : []) {
    const song = toCatalogSong(row ?? {});
    if (song) songs.push(song);
    if (songs.length >= SEARCH_RESULTS_MAX) break;
  }
  return songs;
}

/** One song by id, to store what Meta says about it rather than what a browser sent. */
export async function readCatalogSong(
  graph: GraphClient,
  input: { igUserId: string; userToken: string; audioId: string },
): Promise<CatalogSong | null> {
  if (!AUDIO_ID.test(input.audioId)) return null;
  const body = await graph.get<AudioRow>(
    input.audioId,
    { user_id: input.igUserId },
    input.userToken,
  );
  return toCatalogSong({ ...body, audio_id: body.audio_id ?? input.audioId });
}

/** The `audio_configuration` value of a Reel's container: the documented JSON, `audio_id` only. */
export const audioConfiguration = (audioId: string) => JSON.stringify({ audio_id: audioId });
