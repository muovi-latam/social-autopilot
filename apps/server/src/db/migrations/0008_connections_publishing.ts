import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Connections (issue #23) and publishing (issue #12).
 *
 * - brands.publishing_paused_*: the brand's own pause. A paused brand's posts stay scheduled.
 * - platform_credentials: one credential per brand and provider (`meta` serves Instagram and the
 *   Facebook Page). The token is stored only as AES-256-GCM ciphertext (`token_ciphertext`,
 *   base64 of IV, tag and ciphertext) with the id of the key that encrypted it (`token_key_id`),
 *   so keys can be rotated; the plaintext never reaches the database. Disconnecting deletes the
 *   row. The health facts (scopes, expiry, last check, last success, last error) sit next to it.
 * - platform_connections: per brand and platform, the publishing mode (`manual` by default,
 *   `api`), the platform's pause, and the credential it publishes with.
 * - oauth_sessions: one Facebook Login in progress. The `state` sent to Facebook and the
 *   browser binding cookie are stored only as SHA-256 hashes; the PKCE verifier and, once the
 *   person came back, the long-lived user token are stored encrypted like the credentials. A
 *   session lives 15 minutes and is used once.
 * - publications: one row per post, version and platform (unique), so a version is never
 *   published twice. `mode` is `api` (the worker) or `manual` (a person posted it). `progress`
 *   keeps what was created on the platform so far (container ids, unpublished photo ids, the
 *   moment a create call started), written as each is created, so an attempt resumed after a
 *   crash reuses them instead of creating more. `locked_until` is the worker's lease.
 * - A publication that becomes `published` marks its post published (with its time and external
 *   id); one that becomes `failed` marks its post failed. The approval trigger of migration 0001
 *   still runs on that update, so only an approved latest version can become published. A
 *   published publication is final; nothing in this system ever edits or deletes a post on a
 *   platform.
 * - A new version cancels the queued publications of the post's older versions, and is refused
 *   while a publication of the post is being published.
 *
 * The status lists are frozen copies of the enums in @social-autopilot/core.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table brands
      add column publishing_paused_at timestamptz,
      add column publishing_paused_by text check (length(trim(publishing_paused_by)) > 0),
      add constraint brands_publishing_pause_check
        check ((publishing_paused_at is null) = (publishing_paused_by is null));

    create table platform_credentials (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      provider text not null check (provider in ('meta')),
      method text not null check (method in ('oauth', 'pasted_token')),
      token_key_id text not null check (token_key_id ~ '^[0-9a-f]{16}$'),
      token_ciphertext text not null check (length(token_ciphertext) > 0),
      account jsonb not null,
      scopes text[] not null default '{}',
      status text not null default 'valid'
        check (status in ('valid', 'expired', 'revoked', 'error')),
      expires_at timestamptz,
      data_access_expires_at timestamptz,
      last_checked_at timestamptz,
      last_success_at timestamptz,
      last_error text,
      connected_by text not null check (length(trim(connected_by)) > 0),
      connected_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (brand_id, provider)
    );

    create table platform_connections (
      brand_id uuid not null references brands (id) on delete cascade,
      platform text not null
        check (platform in ('instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok')),
      mode text not null default 'manual' check (mode in ('api', 'manual')),
      credential_id uuid references platform_credentials (id) on delete set null,
      paused_at timestamptz,
      paused_by text check (length(trim(paused_by)) > 0),
      updated_by text,
      updated_at timestamptz not null default now(),
      primary key (brand_id, platform),
      check ((paused_at is null) = (paused_by is null)),
      check (mode = 'manual' or platform in ('instagram', 'facebook'))
    );

    create table oauth_sessions (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      provider text not null check (provider in ('meta')),
      state_hash text not null unique check (state_hash ~ '^[0-9a-f]{64}$'),
      binding_hash text not null check (binding_hash ~ '^[0-9a-f]{64}$'),
      nonce text not null,
      key_id text not null,
      verifier_ciphertext text not null,
      user_token_ciphertext text,
      pages jsonb,
      status text not null default 'started'
        check (status in ('started', 'authorized', 'used')),
      created_by text not null check (length(trim(created_by)) > 0),
      created_at timestamptz not null default now(),
      expires_at timestamptz not null default now() + interval '15 minutes',
      check ((status = 'started') = (user_token_ciphertext is null and pages is null))
    );
    create index oauth_sessions_expires_idx on oauth_sessions (expires_at);

    create table publications (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      post_id uuid not null,
      post_version_id uuid not null,
      platform text not null
        check (platform in ('instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok')),
      mode text not null check (mode in ('api', 'manual')),
      status text not null default 'queued'
        check (status in ('queued', 'publishing', 'published', 'failed', 'cancelled')),
      attempts integer not null default 0 check (attempts >= 0),
      external_id text,
      permalink text,
      error text,
      progress jsonb not null default '{}'::jsonb,
      published_by text check (length(trim(published_by)) > 0),
      next_attempt_at timestamptz,
      locked_until timestamptz,
      started_at timestamptz,
      published_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (post_id, post_version_id, platform),
      foreign key (post_version_id, post_id)
        references post_versions (id, post_id) on delete cascade,
      check ((status = 'published') = (published_at is not null)),
      check (status <> 'published' or published_by is not null),
      check (status = 'publishing' or locked_until is null)
    );
    create index publications_post_idx on publications (post_id, created_at desc);
    create index publications_todo_idx on publications (next_attempt_at)
      where status in ('queued', 'publishing');

    -- Published and cancelled are final. A failed one is queued again by a retry, cancelled by a
    -- new version, or published by a person who posted it by hand.
    create function publication_transition() returns trigger language plpgsql as $$
    begin
      if old.status in ('published', 'cancelled') then
        raise exception 'publication % is already %', old.id, old.status
          using errcode = 'check_violation';
      end if;
      if old.status = 'failed' and new.status = 'publishing' then
        raise exception 'publication % failed; a retry queues it first', old.id
          using errcode = 'check_violation';
      end if;
      if new.post_id <> old.post_id or new.post_version_id <> old.post_version_id
         or new.platform <> old.platform then
        raise exception 'publication % cannot change what it publishes', old.id
          using errcode = 'restrict_violation';
      end if;
      new.updated_at := now();
      return new;
    end;
    $$;
    create trigger publications_transition before update on publications
      for each row execute function publication_transition();

    -- The post follows its publication: published (time, external id) or failed. Runs the
    -- approval trigger of migration 0001 on the post, so an unapproved version never shows as
    -- published.
    create function publication_sets_post_status() returns trigger language plpgsql as $$
    declare
      previous text := case when tg_op = 'UPDATE' then old.status else null end;
    begin
      if new.status = 'published' and previous is distinct from 'published' then
        update posts set status = 'published', published_at = new.published_at,
            external_id = new.external_id, updated_at = now()
          where id = new.post_id;
      elsif new.status = 'failed' and previous is distinct from 'failed' then
        update posts set status = 'failed', updated_at = now()
          where id = new.post_id and status in ('approved', 'scheduled');
      end if;
      return new;
    end;
    $$;
    create trigger publications_set_post_status after insert or update of status on publications
      for each row execute function publication_sets_post_status();

    -- A new version: refused while the post is being published; queued publications of older
    -- versions are cancelled.
    create function new_version_cancels_publications() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from publications where post_id = new.post_id and status = 'publishing'
                   and locked_until > now()) then
        raise exception 'post % is being published right now; try again in a few minutes',
          new.post_id using errcode = 'restrict_violation';
      end if;
      update publications set status = 'cancelled', locked_until = null,
          error = 'replaced by version ' || new.version_number
        where post_id = new.post_id and post_version_id <> new.id
          and status in ('queued', 'publishing', 'failed');
      return new;
    end;
    $$;
    create trigger post_versions_cancel_publications before insert on post_versions
      for each row execute function new_version_cancels_publications();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists post_versions_cancel_publications on post_versions;
    drop table if exists publications, oauth_sessions, platform_connections, platform_credentials;
    drop function if exists new_version_cancels_publications, publication_sets_post_status,
      publication_transition;
    alter table brands
      drop constraint if exists brands_publishing_pause_check,
      drop column if exists publishing_paused_by,
      drop column if exists publishing_paused_at;
  `.execute(db);
}
