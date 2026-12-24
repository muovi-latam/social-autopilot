import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Posting through the company's own Meta app (issue #46, part B).
 *
 * - platform_credentials gains the long-lived Facebook user token of the login
 *   (`user_token_ciphertext`, encrypted like the Page token and with the same key, so a key
 *   rotation re-encrypts both together) and its expiry. Meta's Audio API asks for "a valid User
 *   access token" to search the song catalog and attach a song to a Reel; the Page token keeps
 *   doing everything else. A pasted Page token has none: both columns stay null.
 * - version_songs: the Instagram catalog song chosen for one version of a Reel, at most one,
 *   with what Meta said about it (title, artist, length) when it was chosen. A new version
 *   starts without one. It is never changed once a publication of that version is publishing
 *   or published (enforced by the server, which checks in the same transaction).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table platform_credentials
      add column user_token_ciphertext text check (length(user_token_ciphertext) > 0),
      add column user_token_expires_at timestamptz,
      add constraint platform_credentials_user_token_check
        check (user_token_ciphertext is not null or user_token_expires_at is null);

    create table version_songs (
      post_version_id uuid primary key references post_versions (id) on delete cascade,
      audio_id text not null check (audio_id ~ '^[A-Za-z0-9_-]{1,64}$'),
      title text not null check (length(title) between 1 and 300),
      artist text check (length(artist) <= 300),
      duration_ms integer check (duration_ms >= 0),
      chosen_by text not null check (length(trim(chosen_by)) > 0),
      chosen_at timestamptz not null default now()
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table version_songs;
    alter table platform_credentials
      drop constraint platform_credentials_user_token_check,
      drop column user_token_expires_at,
      drop column user_token_ciphertext;
  `.execute(db);
}
