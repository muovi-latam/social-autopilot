import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Posting by hand (issue #13), on the shared `publications` table of migration 0008.
 *
 * A manual posting is a publication with mode `manual` (store/publications.ts writes it; the
 * trigger of 0008 marks the post published). This migration adds only what that table lacks:
 *
 * - manual_posting_events: what a person did, in order and never edited: `posted` (with the
 *   publication and the permalink), `undone` (with the publication and a reason) and
 *   `not_posted` (a reason, no publication: a post that was not posted never gets one, so the
 *   unique publication per post, version and platform stays free for when it is posted, by a
 *   person or by the worker). A side table rather than columns on `publications`: a post can be
 *   posted and undone more than once, and "not posted" has no publication to hold the reason.
 * - Undo: 0008 makes a published publication final. The one exception added here: a `manual`
 *   publication may go back to `queued`, only in the transaction that recorded an `undone`
 *   event for it (so an undo always has its reason), timed less than 10 minutes after the
 *   publication (MANUAL_UNDO_WINDOW_MINUTES in @social-autopilot/core) and not in the
 *   future. `queued` and not `cancelled`:
 *   cancelled is final, and the same version must stay postable (by hand again, or by the
 *   worker if the platform is switched to the API). The worker never picks a manual post
 *   (listDuePosts needs the post and the platform in `api` mode).
 * - The post follows its publication, as in 0008, in one more case: a publication that leaves
 *   `published` (only the undo above can) puts its post back to `scheduled`, or `approved` when
 *   it has no time, and clears its publish time and external id.
 * - manual_reminders: which reminders of posts to be posted by hand went out (the optional
 *   webhook), one per post and scheduled time, with its attempts.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table manual_posting_events (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      post_id uuid not null,
      post_version_id uuid not null,
      publication_id uuid references publications (id) on delete cascade,
      kind text not null check (kind in ('posted', 'undone', 'not_posted')),
      actor text not null check (length(trim(actor)) > 0),
      reason text check (length(trim(reason)) > 0),
      permalink text check (permalink ~ '^https://'),
      at timestamptz not null,
      created_at timestamptz not null default now(),
      foreign key (post_version_id, post_id)
        references post_versions (id, post_id) on delete cascade,
      check ((kind = 'not_posted') = (publication_id is null)),
      check ((kind = 'posted') = (reason is null)),
      check (kind = 'posted' or permalink is null)
    );
    create index manual_posting_events_post_idx on manual_posting_events (post_id, at desc);
    create trigger manual_posting_events_immutable before update on manual_posting_events
      for each row execute function forbid_update();

    create or replace function publication_transition() returns trigger language plpgsql as $$
    declare
      manual_undo boolean := coalesce(
        old.status = 'published' and new.status = 'queued'
          and old.mode = 'manual' and new.mode = 'manual'
          and exists (
            select 1 from manual_posting_events e
              where e.publication_id = old.id and e.kind = 'undone' and e.created_at = now()
                and e.at >= old.published_at
                and e.at < old.published_at + interval '10 minutes'
                and e.at <= now() + interval '1 minute'
          ),
        false);
    begin
      if old.status in ('published', 'cancelled') and not manual_undo then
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

    create or replace function publication_sets_post_status() returns trigger language plpgsql as $$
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
      elsif previous = 'published' then
        update posts
          set status = case when scheduled_at is null then 'approved' else 'scheduled' end,
              published_at = null, external_id = null, updated_at = now()
          where id = new.post_id and status = 'published';
      end if;
      return new;
    end;
    $$;

    create table manual_reminders (
      post_id uuid not null references posts (id) on delete cascade,
      scheduled_at timestamptz not null,
      attempts integer not null default 0 check (attempts >= 0),
      last_attempt_at timestamptz,
      sent_at timestamptz,
      last_error text,
      created_at timestamptz not null default now(),
      primary key (post_id, scheduled_at)
    );
  `.execute(db);
}

/** Back to migration 0008's functions, word for word. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table if exists manual_reminders, manual_posting_events;

    create or replace function publication_transition() returns trigger language plpgsql as $$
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

    create or replace function publication_sets_post_status() returns trigger language plpgsql as $$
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
  `.execute(db);
}
