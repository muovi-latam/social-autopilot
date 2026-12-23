import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * The weekly loop's tables (docs/design.md §1): signals → topics → posts →
 * versions → approvals, plus the cost log.
 *
 * Approval is a row of its own, tied to one post version and one approver.
 * There is deliberately no column or setting that skips it: a trigger refuses
 * to move a post to approved/scheduled/published unless its latest version has
 * an `approved` row, and a new version sends an approved post back to draft.
 *
 * The status lists below are copies of the enums in @social-autopilot/core,
 * frozen with this migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table brands (
      id uuid primary key default gen_random_uuid(),
      slug text not null unique,
      name text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table signals (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      source text not null,
      summary text not null,
      source_url text,
      payload jsonb not null default '{}'::jsonb,
      observed_at timestamptz not null,
      created_at timestamptz not null default now()
    );
    create index signals_brand_observed_idx on signals (brand_id, observed_at desc);

    create table topics (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      week_start date not null,
      title text not null,
      format text not null check (format in ('image', 'carousel', 'video', 'text')),
      audience text,
      planned_for date,
      status text not null default 'proposed'
        check (status in ('proposed', 'approved', 'rejected', 'drafted')),
      decided_by text,
      decided_at timestamptz,
      decision_note text,
      payload jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check ((status = 'proposed') = (decided_by is null))
    );
    create index topics_brand_week_idx on topics (brand_id, week_start);

    create table topic_signals (
      topic_id uuid not null references topics (id) on delete cascade,
      signal_id uuid not null references signals (id) on delete cascade,
      primary key (topic_id, signal_id)
    );

    create table posts (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      topic_id uuid references topics (id) on delete set null,
      platform text not null
        check (platform in ('instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok')),
      format text not null check (format in ('image', 'carousel', 'video', 'text')),
      status text not null default 'draft'
        check (status in ('draft', 'approved', 'scheduled', 'published', 'failed', 'rejected')),
      publish_mode text not null default 'manual' check (publish_mode in ('api', 'manual')),
      scheduled_at timestamptz,
      published_at timestamptz,
      external_id text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index posts_brand_scheduled_idx on posts (brand_id, scheduled_at);

    create table post_versions (
      id uuid primary key default gen_random_uuid(),
      post_id uuid not null references posts (id) on delete cascade,
      version_number integer not null check (version_number > 0),
      content jsonb not null,
      created_by text not null,
      created_at timestamptz not null default now(),
      unique (post_id, version_number),
      unique (id, post_id)
    );

    create table approvals (
      id uuid primary key default gen_random_uuid(),
      post_id uuid not null,
      post_version_id uuid not null,
      approver text not null check (length(trim(approver)) > 0),
      decision text not null check (decision in ('approved', 'rejected')),
      note text,
      created_at timestamptz not null default now(),
      foreign key (post_version_id, post_id)
        references post_versions (id, post_id) on delete cascade
    );
    create index approvals_post_idx on approvals (post_id, created_at desc);

    create table cost_entries (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      step text not null,
      provider text not null,
      model text,
      units numeric not null check (units >= 0),
      unit text not null,
      cost numeric(14, 6) not null check (cost >= 0),
      currency char(3) not null default 'USD',
      post_id uuid references posts (id) on delete set null,
      topic_id uuid references topics (id) on delete set null,
      created_at timestamptz not null default now()
    );
    create index cost_entries_brand_created_idx on cost_entries (brand_id, created_at);

    -- Versions and approvals are history: they are never edited in place.
    create function forbid_update() returns trigger language plpgsql as $$
    begin
      raise exception '% rows are immutable', tg_table_name using errcode = 'restrict_violation';
    end;
    $$;
    create trigger post_versions_immutable before update on post_versions
      for each row execute function forbid_update();
    create trigger approvals_immutable before update on approvals
      for each row execute function forbid_update();

    -- A post leaves draft only with an approval of its latest version.
    create function require_post_approval() returns trigger language plpgsql as $$
    declare
      latest uuid;
    begin
      if new.status in ('approved', 'scheduled', 'published') then
        select id into latest from post_versions
          where post_id = new.id order by version_number desc limit 1;
        if latest is null or not exists (
          select 1 from approvals where post_version_id = latest and decision = 'approved'
        ) then
          raise exception 'post % has no approval for its latest version', new.id
            using errcode = 'check_violation';
        end if;
      end if;
      return new;
    end;
    $$;
    create trigger posts_require_approval before insert or update of status on posts
      for each row execute function require_post_approval();

    -- Editing a post (a new version) sends an approved or scheduled post back to draft.
    create function new_version_resets_approval() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from posts where id = new.post_id and status = 'published') then
        raise exception 'post % is already published', new.post_id
          using errcode = 'restrict_violation';
      end if;
      update posts set status = 'draft', updated_at = now()
        where id = new.post_id and status in ('approved', 'scheduled');
      return new;
    end;
    $$;
    create trigger post_versions_reset_approval after insert on post_versions
      for each row execute function new_version_resets_approval();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table if exists cost_entries, approvals, post_versions, posts, topic_signals, topics, signals, brands;
    drop function if exists new_version_resets_approval, require_post_approval, forbid_update;
  `.execute(db);
}
