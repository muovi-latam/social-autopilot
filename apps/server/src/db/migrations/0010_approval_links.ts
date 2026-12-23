import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Approval links (issue #45). The company's assistant cannot approve a post; it asks for a link
 * that opens the post in the dashboard, where a person reads the checks and approves it there.
 *
 * - approval_links: one row per link, bound to one version of one post. Only the SHA-256 of the
 *   token is stored, so the table does not hold a usable link. A link is used once (`used_at`)
 *   and expires (`expires_at`); both are final.
 *
 * The link approves nothing: the approval is the dashboard's own, with every rule of 0001 and
 * 0007 applying as for any approval.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table approval_links (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      post_id uuid not null,
      post_version_id uuid not null,
      token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
      created_by text not null check (length(trim(created_by)) > 0),
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      used_at timestamptz,
      foreign key (post_version_id, post_id)
        references post_versions (id, post_id) on delete cascade,
      check (expires_at > created_at)
    );
    create index approval_links_post_idx on approval_links (post_id, created_at desc);

    -- A used link stays used; nothing else about a link changes.
    create or replace function approval_link_update() returns trigger language plpgsql as $$
    begin
      if old.used_at is not null
        or new.id <> old.id or new.brand_id <> old.brand_id or new.post_id <> old.post_id
        or new.post_version_id <> old.post_version_id or new.token_hash <> old.token_hash
        or new.created_by <> old.created_by or new.created_at <> old.created_at
        or new.expires_at <> old.expires_at or new.used_at is null then
        raise exception 'an approval link can only be marked used, once'
          using errcode = '23514';
      end if;
      return new;
    end $$;
    create trigger approval_links_update before update on approval_links
      for each row execute function approval_link_update();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table if exists approval_links;
    drop function if exists approval_link_update();
  `.execute(db);
}
