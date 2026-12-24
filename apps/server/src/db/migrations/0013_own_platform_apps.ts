import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Posting through the company's own YouTube, LinkedIn and X apps (issue #46, part C).
 *
 * - platform_credentials and oauth_sessions accept the providers `google` (YouTube),
 *   `linkedin` (the person's own LinkedIn profile) and `x`, next to `meta`. One credential per
 *   brand and provider, as before.
 * - platform_credentials gains the refresh token a login may give (Google for desktop apps, X
 *   with `offline.access`), encrypted like the access token and with the same key, so a key
 *   rotation re-encrypts both together, and its expiry when the platform says one. LinkedIn
 *   gives self-serve apps none: both columns stay null and the person reconnects.
 * - platform_connections allows the API mode on youtube, linkedin and x too. TikTok stays
 *   manual only: an unaudited TikTok app posts private only.
 *
 * Unnamed checks of migration 0008 are found by their definition, not by a guessed name, on
 * the table the search path names (`::regclass`), never on a same-named table of another schema.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table platform_credentials drop constraint platform_credentials_provider_check;
    alter table platform_credentials
      add constraint platform_credentials_provider_check
        check (provider in ('meta', 'google', 'linkedin', 'x')),
      add column refresh_token_ciphertext text check (length(refresh_token_ciphertext) > 0),
      add column refresh_token_expires_at timestamptz,
      add constraint platform_credentials_refresh_token_check
        check (refresh_token_ciphertext is not null or refresh_token_expires_at is null);

    alter table oauth_sessions drop constraint oauth_sessions_provider_check;
    alter table oauth_sessions
      add constraint oauth_sessions_provider_check
        check (provider in ('meta', 'google', 'linkedin', 'x'));

    do $$
    declare
      name text;
    begin
      for name in
        select c.conname from pg_constraint c
         where c.conrelid = 'platform_connections'::regclass and c.contype = 'c'
           and pg_get_constraintdef(c.oid) like '%''manual''%'
           and pg_get_constraintdef(c.oid) like '%facebook%'
           and c.conname <> 'platform_connections_mode_check'
      loop
        execute format('alter table platform_connections drop constraint %I', name);
      end loop;
    end;
    $$;
    alter table platform_connections
      add constraint platform_connections_api_mode_check
        check (mode = 'manual' or platform in ('instagram', 'facebook', 'youtube', 'linkedin', 'x'));
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from platform_credentials where provider <> 'meta';
    delete from oauth_sessions where provider <> 'meta';
    update platform_connections set mode = 'manual'
      where platform not in ('instagram', 'facebook');
    alter table platform_connections drop constraint platform_connections_api_mode_check;
    alter table platform_connections
      add constraint platform_connections_check1
        check (mode = 'manual' or platform in ('instagram', 'facebook'));
    alter table oauth_sessions drop constraint oauth_sessions_provider_check;
    alter table oauth_sessions
      add constraint oauth_sessions_provider_check check (provider in ('meta'));
    alter table platform_credentials
      drop constraint platform_credentials_refresh_token_check,
      drop column refresh_token_expires_at,
      drop column refresh_token_ciphertext,
      drop constraint platform_credentials_provider_check;
    alter table platform_credentials
      add constraint platform_credentials_provider_check check (provider in ('meta'));
  `.execute(db);
}
