import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Rendering post versions (issue #9).
 *
 * - render_sets: one row per render of a version. Versions are immutable, so a render never
 *   edits one: a new version is rendered as a new set, and rendering the same version again
 *   adds another set. The newest finished set is the version's current render; older sets stay
 *   for the record. A set holds how each media slot was filled (`slots`), the checks the render
 *   raised and, once done, its files (renders). `locked_until` is the worker's lease: a
 *   worker that dies mid-render leaves the lease to expire and another one picks the set up.
 *   At most one set per version is queued or rendering at a time.
 * - A trigger queues a set for every new version whose media plan names a template, and closes
 *   the queued sets of the post's older versions as superseded.
 * - renders: the stored outputs (PNG slides or images, an MP4), by content address in the
 *   media store. Written in the same transaction that marks the set done, so a set is either
 *   done with all its files or has none; never updated.
 * - render_video_jobs: a submitted video generation job, as the llm package's VideoJob JSON, so
 *   polling survives a restart. `status` moves from `pending` once, under a row lock; the job's
 *   budget reservation can be settled only once (store/costs.ts), so a job resumed after a
 *   crash between the settle and the status update is never charged twice.
 * - budget_reservations.post_id / post_version_id and cost_entries.post_version_id: what a paid
 *   call was for. The reservation carries it, so a cost settled by another process (a video job
 *   polled after a restart) is still recorded against its version.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table budget_reservations
      add column post_id uuid references posts (id) on delete set null,
      add column post_version_id uuid references post_versions (id) on delete set null;
    alter table cost_entries
      add column post_version_id uuid references post_versions (id) on delete set null;
    create index cost_entries_post_version_idx on cost_entries (post_version_id)
      where post_version_id is not null;

    create table render_sets (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      post_id uuid not null references posts (id) on delete cascade,
      post_version_id uuid not null references post_versions (id) on delete cascade,
      trigger text not null check (trigger in ('version', 'retry')),
      requested_by text check (length(trim(requested_by)) > 0),
      status text not null default 'queued'
        check (status in ('queued', 'rendering', 'done', 'failed')),
      reason text,
      slots jsonb,
      checks jsonb not null default '[]'::jsonb,
      ai_badge boolean not null default false,
      voice boolean not null default false,
      locked_until timestamptz,
      queued_at timestamptz not null default now(),
      started_at timestamptz,
      finished_at timestamptz,
      check ((status in ('done', 'failed')) = (finished_at is not null)),
      check (status = 'queued' or started_at is not null or status = 'failed'),
      check ((trigger = 'retry') = (requested_by is not null))
    );
    create index render_sets_post_idx on render_sets (post_id, queued_at desc);
    create index render_sets_version_idx on render_sets (post_version_id, queued_at desc);
    create index render_sets_todo_idx on render_sets (queued_at)
      where status in ('queued', 'rendering');
    create unique index render_sets_one_active_key on render_sets (post_version_id)
      where status in ('queued', 'rendering');

    create table renders (
      id uuid primary key default gen_random_uuid(),
      render_set_id uuid not null references render_sets (id) on delete cascade,
      post_version_id uuid not null references post_versions (id) on delete cascade,
      kind text not null check (kind in ('image', 'video')),
      index integer not null check (index >= 0),
      storage_key text not null,
      mime text not null check (mime in ('image/png', 'video/mp4')),
      width integer not null check (width > 0),
      height integer not null check (height > 0),
      duration_seconds numeric(10, 3) check (duration_seconds >= 0),
      size_bytes bigint not null check (size_bytes > 0),
      report jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      unique (render_set_id, index),
      check (kind = 'video' or duration_seconds is null)
    );
    create index renders_version_idx on renders (post_version_id);
    create trigger renders_immutable before update on renders
      for each row execute function forbid_update();

    create table render_video_jobs (
      id uuid primary key default gen_random_uuid(),
      render_set_id uuid not null references render_sets (id) on delete cascade,
      slot_index integer not null check (slot_index >= 0),
      job jsonb not null,
      status text not null default 'pending'
        check (status in ('pending', 'done', 'failed')),
      media_id uuid references media_items (id),
      error text,
      created_at timestamptz not null default now(),
      finished_at timestamptz,
      unique (render_set_id, slot_index),
      check ((status = 'pending') = (finished_at is null)),
      check (status <> 'done' or media_id is not null)
    );
    create index render_video_jobs_pending_idx on render_video_jobs (created_at)
      where status = 'pending';
    -- A finished job is final: it cannot go back to pending or change its outcome.
    create function render_video_job_final() returns trigger language plpgsql as $$
    begin
      if old.status <> 'pending' then
        raise exception 'video job % is already %', old.id, old.status
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger render_video_jobs_final before update on render_video_jobs
      for each row execute function render_video_job_final();

    -- Every new version with a template is queued for rendering; the post's older queued
    -- renders are closed, since nobody will look at them.
    create function post_version_queue_render() returns trigger language plpgsql as $$
    begin
      update render_sets set status = 'failed', finished_at = now(),
          reason = 'superseded by version ' || new.version_number
        where post_id = new.post_id and status = 'queued';
      if coalesce(new.content -> 'mediaPlan' ->> 'templateId', '') <> '' then
        insert into render_sets (brand_id, post_id, post_version_id, trigger)
          select p.brand_id, p.id, new.id, 'version' from posts p where p.id = new.post_id;
      end if;
      return new;
    end;
    $$;
    create trigger post_versions_queue_render after insert on post_versions
      for each row execute function post_version_queue_render();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists post_versions_queue_render on post_versions;
    drop table if exists render_video_jobs;
    drop table if exists renders;
    drop table if exists render_sets;
    drop function if exists post_version_queue_render, render_video_job_final;
    drop index if exists cost_entries_post_version_idx;
    alter table cost_entries drop column if exists post_version_id;
    alter table budget_reservations
      drop column if exists post_version_id,
      drop column if exists post_id;
  `.execute(db);
}
